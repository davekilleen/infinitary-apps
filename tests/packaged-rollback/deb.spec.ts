import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { reportSummary } from "@shared/feed";
import { MOCK_COMPLETION_TEXT, startMockProvider } from "../e2e/mockProvider";
import { promptInput } from "../e2e/prompt";
import { reportLine, taskKey } from "../e2e/rails";
import { scratchDir } from "../helpers/scratchDirs";
import { appProcesses, type InstalledApp, launchInstalled } from "../installed/installedApp";

function checkSchema(data: string) {
  const db = new DatabaseSync(join(data, "firstmate.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
      version: 197,
    });
    expect(db.prepare("PRAGMA quick_check").all()).toEqual([{ quick_check: "ok" }]);
  } finally {
    db.close();
  }
}

async function writeTask(app: InstalledApp, stage: string) {
  const repo = scratchDir(`rollback-${stage}-repo-`);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@localhost");
  writeFileSync(join(repo, "README.md"), "# A disposable project\n");
  git("add", "README.md");
  git("commit", "-m", "Start project");
  const { page } = app;
  await page.evaluate((path) => window.infinitary.repos.setup({ kind: "adopt", path }), repo);
  const title = `tidy the readme in ${basename(repo)}`;
  const input = promptInput(page);
  await input.fill(`commission a crewmate: ${title}`);
  await input.press("Enter");
  const key = await taskKey(page, title);
  await expect(
    reportLine(page, key).filter({ hasText: reportSummary(MOCK_COMPLETION_TEXT) }),
  ).toBeVisible({ timeout: 60_000 });
  return { key, title };
}

test("official 0.8.22 reopens saved work written by the fork 0.8.22 deb", async () => {
  test.setTimeout(240_000);
  const { OFFICIAL_DEB_APP, FORK_DEB_APP } = process.env;
  if (!OFFICIAL_DEB_APP || !FORK_DEB_APP)
    throw new Error("Both extracted .deb binaries are required");
  const home = scratchDir("rollback-home-");
  process.env.HOME = home;
  process.env.XDG_CACHE_HOME = join(home, "cache");
  process.env.XDG_DATA_HOME = join(home, "data");
  process.env.XDG_STATE_HOME = join(home, "state");
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  const seed = join(home, "seed", "infinitary");
  const copy = join(home, "copy", "infinitary");
  const mock = await startMockProvider();
  async function withPackage<T>(
    executable: string,
    data: string,
    signIn: boolean,
    check: (app: InstalledApp) => Promise<T>,
  ): Promise<T> {
    process.env.XDG_CONFIG_HOME = join(data, "..");
    process.env.INFINITARY_INSTALLED_APP = executable;
    const app = await launchInstalled({ ownDataDir: data, signIn, reuseMockProvider: mock });
    try {
      const health = await app.page.evaluate(() => window.infinitary.app.healthcheck());
      expect(health).toMatchObject({ ok: true, platform: "linux", version: "0.8.22" });
      const processes = appProcesses(app.process.pid as number);
      expect(processes.some((child) => child.seccomp === 2 && child.ownPidNamespace)).toBe(true);
      expect(processes.filter((child) => child.args.includes("--no-sandbox"))).toEqual([]);
      return await check(app);
    } finally {
      await app.close();
    }
  }
  try {
    const original = await test.step("official package writes a disposable task", async () => {
      const item = await withPackage(OFFICIAL_DEB_APP, seed, true, (app) => writeTask(app, "seed"));
      checkSchema(seed);
      return item;
    });
    mkdirSync(join(copy, ".."));
    cpSync(seed, copy, {
      recursive: true,
      filter: (path) => !basename(path).startsWith("Singleton"),
    });
    const fork =
      await test.step("fork package reads the copied task and saves a new task", async () => {
        const item = await withPackage(FORK_DEB_APP, copy, false, async (app) => {
          expect(await taskKey(app.page, original.title)).toBe(original.key);
          return writeTask(app, "fork");
        });
        checkSchema(copy);
        return item;
      });
    await test.step("official package reads both tasks from the fork-written data", async () => {
      // Launching on the seed instead simulates a rollback that lost the fork's write.
      const rollback = process.env.ROLLBACK_CHECK_SEED === "1" ? seed : copy;
      await withPackage(OFFICIAL_DEB_APP, rollback, false, async (app) => {
        expect(await taskKey(app.page, original.title)).toBe(original.key);
        const current = await app.page.evaluate(
          async (wanted) =>
            (await window.infinitary.tasks.board()).tasks.find((entry) => entry.title === wanted)
              ?.key,
          fork.title,
        );
        expect(current, "Fork-written task missing after rollback").toBe(fork.key);
      });
      checkSchema(rollback);
    });
    console.log(`Official → fork → official: retained ${original.key} and ${fork.key}, schema 197`);
  } finally {
    await mock.close();
  }
});
