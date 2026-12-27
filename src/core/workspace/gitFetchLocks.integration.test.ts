import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { git } from "./git";

// This file chains real git and is not about the utility-QoS clamp (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * A fetch the app makes in a project where a stopped git left an empty lock
 * beside a branch, on real repositories (INF-14130: "an empty lock file a
 * stopped git left beside a branch no longer makes every app fetch that
 * writes or prunes that branch fail"). Git can use different diagnostics
 * for the same collision depending on its version and the operation.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Git as a person runs it, outside the app. */
function byHand(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      ...["-c", "maintenance.auto=false", "-c", "user.name=Lock Test"],
      ...["-c", "user.email=lock@test", "-C", dir, ...args],
    ],
    { encoding: "utf8" },
  ).trim();
}

/** A project cloned from its host with a `main` and a `gone` branch, and the host's folder. */
function clonedProject(projectName = "project"): { host: string; project: string } {
  const root = realpathSync(scratchDir("infinitary-fetch-locks-"));
  const [host, project] = [join(root, "host"), join(root, projectName)];
  byHand(root, "init", "--quiet", "--initial-branch=main", host);
  byHand(host, "commit", "--quiet", "--allow-empty", "-m", "first");
  byHand(host, "branch", "gone");
  byHand(root, "clone", "--quiet", host, project);
  return { host, project };
}

/** An empty lock beside `ref`, as a git stopped three days ago left it. */
function leftOverLock(project: string, ref: string): string {
  const lock = join(project, ".git", `${ref}.lock`);
  writeFileSync(lock, "");
  const threeDaysAgo = (Date.now() - 3 * DAY_MS) / 1000;
  utimesSync(lock, threeDaysAgo, threeDaysAgo);
  return lock;
}

it("fetches a branch that moved on its host, past an empty lock a stopped git left beside it", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { host, project } = clonedProject();
  byHand(host, "commit", "--quiet", "--allow-empty", "-m", "second");
  const lock = leftOverLock(project, "refs/remotes/origin/main");
  // The read of a project's newest version before a task starts (`fetchDefaultBranchOnce`).
  await git(
    project,
    ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"],
    { timeoutMs: 30_000, env: { GIT_TERMINAL_PROMPT: "0" } },
  );
  expect(byHand(project, "rev-parse", "refs/remotes/origin/main")).toBe(
    byHand(host, "rev-parse", "main"),
  );
  expect(existsSync(lock)).toBe(false);
});

it("fetches past a stale lock with unusual branch and checkout names", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Windows does not allow a newline in a directory name.
  const { host, project } = clonedProject(
    process.platform === "win32" ? "project" : "project\nfolder",
  );
  const branch = "with\u00a0space";
  const ref = `refs/remotes/origin/${branch}`;
  byHand(host, "checkout", "--quiet", "-b", branch);
  byHand(host, "commit", "--quiet", "--allow-empty", "-m", "second");
  const lock = leftOverLock(project, ref);
  await git(project, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`], {
    timeoutMs: 30_000,
  });
  expect(byHand(project, "rev-parse", ref)).toBe(byHand(host, "rev-parse", branch));
  expect(existsSync(lock)).toBe(false);
});

it.each([
  { name: "a fresh empty lock", contents: "", isOld: false },
  { name: "an old lock with contents", contents: "pending update", isOld: true },
])("preserves $name and leaves the tracking ref unchanged", async ({ contents, isOld }) => {
  const { host, project } = clonedProject();
  const ref = "refs/remotes/origin/main";
  const previous = byHand(project, "rev-parse", ref);
  byHand(host, "commit", "--quiet", "--allow-empty", "-m", "second");
  const lock = join(project, ".git", `${ref}.lock`);
  writeFileSync(lock, contents);
  if (isOld) {
    const threeDaysAgo = (Date.now() - 3 * DAY_MS) / 1000;
    utimesSync(lock, threeDaysAgo, threeDaysAgo);
  }
  await expect(
    git(project, ["fetch", "--quiet", "origin"], { timeoutMs: 30_000 }),
  ).rejects.toThrow();
  expect(readFileSync(lock, "utf8")).toBe(contents);
  expect(byHand(project, "rev-parse", ref)).toBe(previous);
});

// Review of this fix: ssh and sign-in helpers a fetch starts must not read text as ASCII.
it("leaves the person's locale to the programs a fetch starts", async () => {
  vi.stubEnv("LC_ALL", "de_DE.UTF-8");
  const { host, project } = clonedProject();
  byHand(host, "commit", "--quiet", "--allow-empty", "-m", "second");
  const heard = join(project, ".git", "heard-locale");
  byHand(
    project,
    "config",
    "remote.origin.uploadpack",
    `printf %s "$LC_ALL" > '${heard.replaceAll("\\", "/")}'; git-upload-pack`,
  );
  await git(project, ["fetch", "--quiet", "origin"], { timeoutMs: 30_000 });
  expect(readFileSync(heard, "utf8")).toBe("de_DE.UTF-8");
});

it("prunes a branch deleted on its host, past an empty lock a stopped git left beside it", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { host, project } = clonedProject();
  byHand(host, "branch", "--quiet", "-D", "gone");
  const lock = leftOverLock(project, "refs/remotes/origin/gone");
  await git(project, ["fetch", "--quiet", "--prune", "origin"], { timeoutMs: 30_000 });
  expect(byHand(project, "branch", "--remotes", "--format=%(refname)").split("\n")).toEqual([
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  expect(existsSync(lock)).toBe(false);
});
