import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeHost } from "../../tests/helpers/bootedCore";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { type Core, startCore } from "./index";
import { appendOverflow, capWithOverflow, overflowFilePath, withPastedFiles } from "./overflow";
import { type AppPaths, appPathsFor } from "./paths";
import { catalogRefreshesSettled } from "./pi/modelRuntime";
import { KeptFilesStore } from "./tasks/keptFilesStore";
import { seedTask } from "./tasks/seedTask";

/**
 * The ask (INF-15303): the retention purge, Settings' Purge task data,
 * finishes every task. A task folder that refused removal threw out of the
 * purge's first loop, so every task after it, every task row and the rest
 * of the purge stayed. A folder that refuses now leaves the rest to go, and
 * the purge answers that refusal once they have.
 */
it("purges every other task, every row and the first mate's transcripts past a folder that refuses removal, then answers its refusal", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const userData = scratchDir("dispatcher-purge-");
  const paths = appPathsFor(userData);
  // A crewmate's evidence folder it left read-only: its picture cannot be unlinked.
  const evidence = join(paths.crewmatesDir, "t-footer", "evidence");
  const core = await startCore(fakeHost(userData).host);
  try {
    for (const [id, title] of [
      ["t-footer", "Photograph the footer"],
      ["t-rivets", "Count the rivets"],
    ] as const)
      seedTask(core.services.tasks, { id, title, status: "cancelled" });
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "footer.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    chmodSync(evidence, 0o500);
    const rivets = join(paths.crewmatesDir, "t-rivets", "sessions");
    mkdirSync(rivets, { recursive: true });
    writeFileSync(join(rivets, "s1.jsonl"), `${JSON.stringify({ type: "user", uuid: "a" })}\n`);
    mkdirSync(paths.firstmateSessionsDir, { recursive: true });
    const firstmate = join(paths.firstmateSessionsDir, "seat.jsonl");
    writeFileSync(firstmate, `${JSON.stringify({ type: "session", id: "seat" })}\n`);
    // INF-17536: the full copies of long texts go too, whatever wrote them.
    const report = "Row 12 of the hull has 48 rivets.\n".repeat(400);
    withPastedFiles("Count these", [{ text: report }]);
    capWithOverflow(report, "task-report");
    capWithOverflow(report, "crew-status-report", { byContent: true });
    capWithOverflow(report, "job-exit-tail", { keep: "tail" });
    appendOverflow(overflowFilePath("job-output", "30d411a0"), report);
    expect(readdirSync(paths.overflowDir)).toHaveLength(5);

    await expect(core.dispatch("inf:retention:purge", [])).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(core.services.tasks.list()).toEqual([]);
    expect(existsSync(join(paths.crewmatesDir, "t-rivets"))).toBe(false);
    expect(existsSync(firstmate)).toBe(false);
    expect(readdirSync(paths.overflowDir)).toEqual([]);
    expect(existsSync(join(evidence, "footer.png"))).toBe(true);
  } finally {
    if (existsSync(evidence)) chmodSync(evidence, 0o700);
    await core.dispose();
    await catalogRefreshesSettled();
    vi.unstubAllEnvs();
    rmSync(userData, { recursive: true, force: true });
  }
}, 30_000);

/*
 * The follow-up ask (INF-18844): a folder of the first mate's own that refused
 * removal threw out of the purge right there, so the messages still on their
 * way to the first mate, the activity feed, knowledge, the panels' files, kept
 * files and card links all stayed.
 *
 * Rule: whichever of these folders refuse removal, the purge deletes everything
 * else, then answers with what refused; once they can be removed, the next
 * purge deletes them too and answers no refusal, except a task's folder, which
 * the next start removes (`purgedFolders.ts`).
 *
 * A bounded check on a started core: every set of the six places the purge
 * removes a conversation's files from - a task's folder, each of the first
 * mate's four and the long texts - with each place in the set read-only, as a
 * changed permission leaves it.
 */

/** A file in each place; the folder that holds it is the one made read-only. */
const PLACES = {
  "a task's folder": (paths) => join(paths.crewmatesDir, "t-footer", "evidence", "footer.png"),
  "the Pi record": (paths) => join(paths.firstmateSessionsDir, "seat.jsonl"),
  "the Claude copies": (paths) => join(paths.firstmateClaudeDir, "seat.jsonl"),
  "the Antigravity record": (paths) => join(paths.firstmateAntigravityDir, "seat.jsonl"),
  "the supervision record": (paths) => join(paths.supervisionSessionsDir, "seat.jsonl"),
  "a long text": (paths) => join(paths.overflowDir, "job-output-30d411a0", "output.txt"),
} satisfies Record<string, (paths: AppPaths) => string>;
type Place = keyof typeof PLACES;
const NAMES = Object.keys(PLACES) as Place[];
const SETS = Array.from({ length: 2 ** NAMES.length }, (_, set) =>
  NAMES.filter((_, place) => set & (1 << place)),
);

const DIRECTION = "Count rivets by row.";
/** A command that left the turn which ran it, saved so a restart can tell what became of it. */
const LEFT_COMMAND = {
  id: "left-1",
  key: "infinitary-task-axi tasks --key HUL-1",
  command: "infinitary-task-axi tasks",
  given: "--key HUL-1",
  asks: [],
  startedAt: 1,
};

describe("a purge past every set of folders that refuse removal", () => {
  let userData: string;
  let paths: AppPaths;
  let core: Core;
  beforeAll(async () => {
    vi.stubEnv("PI_OFFLINE", "1");
    userData = scratchDir("dispatcher-purge-refusals-");
    paths = appPathsFor(userData);
    core = await startCore(fakeHost(userData).host);
  }, 60_000);
  afterAll(async () => {
    await core?.dispose();
    await catalogRefreshesSettled();
    vi.unstubAllEnvs();
    rmSync(userData, { recursive: true, force: true });
  });

  const fileOf = (place: Place) => PLACES[place](paths);

  async function fill() {
    seedTask(core.services.tasks, {
      id: "t-footer",
      title: "Photograph the footer",
      status: "cancelled",
    });
    for (const place of NAMES) {
      mkdirSync(dirname(fileOf(place)), { recursive: true });
      writeFileSync(fileOf(place), "Row 12 of the hull has 48 rivets.\n");
    }
    // No model is signed in here, so the message waits on its way to the first mate.
    await core.dispatch("inf:converse", ["Count the rivets by row"]);
    core.services.settings.setFirstmateLeftCommands([LEFT_COMMAND]);
    core.services.activity.record({ kind: "info", text: "Counted 48 rivets" });
    await core.dispatch("inf:knowledge:direction:set", [
      { op: "add", text: DIRECTION, scope: "everywhere", reason: "The captain asked" },
    ]);
    mkdirSync(join(paths.panelFilesDir, "rivets"), { recursive: true });
    writeFileSync(join(paths.panelFilesDir, "rivets", "count.csv"), "12,48\n");
    const leftovers = join(paths.crewmatesDir, "t-hull");
    mkdirSync(leftovers, { recursive: true });
    writeFileSync(join(leftovers, "build.log"), "48 rivets\n");
    await new KeptFilesStore(paths.keptFilesDir, paths.worktreeTrashDir, () => {}).keepLeftovers(
      "t-hull",
      leftovers,
      ["build.log"],
      { key: "HUL-1", title: "Rivet the hull", closedAt: 1, until: null, at: 1 },
    );
  }

  /**
   * What `fill` put there besides those files, each read as itself: a purge
   * that goes through files its own row and activity line, "task data purged".
   */
  const REST: Record<string, () => boolean | undefined> = {
    "the task": () => core.services.tasks.get("t-footer") !== undefined,
    "the message": () =>
      core.services.tasks.capture.listAsks().some((ask) => ask.text === "Count the rivets by row"),
    "its way to the first mate": () =>
      core.services.recordDatabase
        .prepare("SELECT 1 FROM inbox WHERE payload LIKE '%Count the rivets by row%'")
        .get() !== undefined,
    "the saved command": () => core.services.settings.getFirstmateLeftCommands().length > 0,
    "the activity line": () =>
      core.services.activity.recent(100).some((line) => line.text === "Counted 48 rivets"),
    "the direction": () => core.services.knowledge?.directions.every().includes(DIRECTION),
    "the panel's file": () => existsSync(join(paths.panelFilesDir, "rivets", "count.csv")),
    "the kept files": () => existsSync(join(paths.keptFilesDir, "HUL-1")),
  };

  const left = () => [
    ...NAMES.filter((place) => existsSync(fileOf(place))),
    ...Object.keys(REST).filter((name) => REST[name]?.()),
  ];

  it.each(SETS.map((refusing) => ({ name: refusing.join(", ") || "none", refusing })))(
    "refusing: $name",
    async ({ refusing }) => {
      await fill();
      expect(left()).toEqual([...NAMES, ...Object.keys(REST)]);
      const folders = refusing.map((place) => dirname(fileOf(place)));
      const linksEnded = vi.spyOn(core.services.cardLinks, "endWhereCardGone");
      const purge = () =>
        core.dispatch("inf:retention:purge", []).then(
          () => undefined,
          (caught: NodeJS.ErrnoException) => caught,
        );
      for (const folder of folders) chmodSync(folder, 0o500);
      const refusal = await purge();
      const stayed = left();
      const ended = linksEnded.mock.calls.length;
      linksEnded.mockRestore();
      for (const folder of folders) if (existsSync(folder)) chmodSync(folder, 0o700);
      // Before any check, so a set that fails leaves nothing for the next one.
      const again = await purge();

      expect(stayed).toEqual(refusing);
      expect(ended).toBe(1);
      // Settings shows these words, which name a folder that stayed.
      expect(refusal?.code).toBe(refusing.length > 0 ? "EACCES" : undefined);
      expect(folders.filter((folder) => refusal?.message.includes(folder))).toHaveLength(
        refusing.length > 0 ? 1 : 0,
      );
      expect(again).toBeUndefined();
      expect(left()).toEqual(refusing.filter((place) => place === "a task's folder"));
    },
  );
});
