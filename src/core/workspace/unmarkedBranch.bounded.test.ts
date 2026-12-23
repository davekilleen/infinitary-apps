import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor } from "../paths";
import { git } from "./git";
import { WorkspaceService } from "./workspaceService";

/**
 * The rule (INF-15370): a start marks the task's branch only after git made
 * it in the task's working copy, so a quit between the two leaves an
 * unmarked branch there, and the task's next start must reuse that copy and
 * branch instead of refusing. A start takes an unmarked branch as its task's
 * only when the branch is checked out in the task's own working copy of the
 * same project, no other task's mark or saved name claims it, and it is the
 * name this start would give the task - its written name, or its stem with
 * the task's code. Any other branch keeps its commit and mark, and its copy
 * is left as it was.
 * A bounded check: every combination below, each copy made by the git
 * command the start runs for a new copy, `git worktree add -b`, with no mark
 * after it, then started through `WorkspaceService.createTaskWorktree`. The
 * expected answer is worked out from what the case made, never from the
 * code's own reading.
 */

// Integration budget (docs/test-cohorts.md): real git on every case, about
// fifteen gits a case and 48 cases in four lanes at once; the sweep is one
// test, so its budget is the whole sweep's.
vi.setConfig({ testTimeout: 15_000 });

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/** The task whose mark or saved name claims a branch in the cases where another task owns it. */
const OTHER_TASK = "zzzz9999";

type Case = {
  /** The name the start is sent: a written one, or a stem it adds the task's code to. */
  request: "written" | "generated";
  /** Where the copy on the branch is: the task's own path, or a folder of its own. */
  place: "own path" | "elsewhere";
  /** The copy's branch: the name this start would choose, or one it would not. */
  name: "this start's" | "another";
  /** Another task's claim on the branch: none, its mark in the project, or its record's saved name. */
  claimed: "none" | "mark" | "saved name";
  /** Whose checkout the copy is: this project's, or another project's on a branch of the same name. */
  project: "same" | "another";
};

function cases(): Case[] {
  const all: Case[] = [];
  for (const request of ["written", "generated"] as const)
    for (const place of ["own path", "elsewhere"] as const)
      for (const name of ["this start's", "another"] as const)
        for (const claimed of ["none", "mark", "saved name"] as const)
          for (const project of ["same", "another"] as const)
            all.push({ request, place, name, claimed, project });
  return all;
}

function named(c: Case): string {
  return [
    `${c.request} name`,
    `copy at ${c.place}`,
    `on ${c.name} name`,
    c.claimed === "none" ? "no claim" : `another task's ${c.claimed}`,
    `${c.project} project`,
  ].join(", ");
}

/** A project with one commit on main. */
async function project(): Promise<string> {
  const dir = scratchDir("infinitary-unmarked-branch-repo-");
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
  await git(dir, ["config", "user.name", "Unmarked Branch Test"]);
  await git(dir, ["config", "user.email", "unmarked-branch@test"]);
  await git(dir, ["config", "maintenance.auto", "false"]);
  writeFileSync(join(dir, "README.md"), "# project\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "init"]);
  return dir;
}

const markOf = (repo: string, branch: string) =>
  git(repo, ["config", "--get", `branch.${branch}.infinitaryTask`]).catch(() => "");

/** What a reuse and a refusal must both leave as they were: the copy's branch, commit and files. */
const copyState = (cwd: string) =>
  git(cwd, ["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);

const LANES = 4;

describe("a start takes an unmarked branch as its task's only when a quit left it in the task's own copy", () => {
  it("holds for every combination of name, copy's place, copy's branch, another task's claim and project", async () => {
    const all = cases();
    expect(all).toHaveLength(48);
    const template = await project();
    await Promise.all(
      Array.from({ length: LANES }, async (_, lane) => {
        const repo = scratchDir("infinitary-unmarked-branch-lane-");
        cpSync(template, repo, { recursive: true });
        const other = await project();
        const paths = appPathsFor(scratchDir("infinitary-unmarked-branch-home-"));
        const elsewhere = scratchDir("infinitary-unmarked-branch-elsewhere-");
        mkdirSync(paths.worktreesDir, { recursive: true });
        const workspace = new WorkspaceService(paths, { pool: false });
        const lanes = all.filter((_, at) => at % LANES === lane);
        for (const [n, c] of lanes.entries()) {
          const taskId = `ub${lane}x${String(n).padStart(3, "0")}`;
          const own = join(paths.worktreesDir, taskId);
          const written = `work/c${lane}-${n}`;
          const stem = `inf/c${lane}-${n}`;
          // What a start with nothing taken names it: the stem and the id's first four characters.
          const chosen = c.request === "written" ? written : `${stem}-${taskId.slice(0, 4)}`;
          const branch =
            c.name === "this start's"
              ? chosen
              : c.request === "written"
                ? `${written}-old`
                : `${stem}-${OTHER_TASK.slice(0, 4)}`;
          const cwd = c.place === "own path" ? own : join(elsewhere, taskId);
          const holder = c.project === "same" ? repo : other;
          await git(holder, ["worktree", "add", "--quiet", "-b", branch, cwd, "main"]);
          // The branch is this project's in every case, so only whose checkout the copy is differs.
          if (c.project === "another") await git(repo, ["branch", branch, "main"]);
          if (c.claimed === "mark")
            await git(repo, ["config", `branch.${branch}.infinitaryTask`, OTHER_TASK]);
          // Another task's record, as the start reads every saved branch of the project's other tasks.
          const savedByAnother = (name: string) => c.claimed === "saved name" && name === branch;
          writeFileSync(join(cwd, "notes.txt"), "kept\n");
          const head = await git(repo, ["rev-parse", `refs/heads/${branch}`]);
          const before = await copyState(cwd);
          const takes =
            c.place === "own path" &&
            c.project === "same" &&
            c.name === "this start's" &&
            c.claimed === "none";

          const start = workspace.createTaskWorktree(
            taskId,
            repo,
            undefined,
            undefined,
            c.request === "written" ? { name: written, savedByAnother } : { stem, savedByAnother },
          );
          if (takes) {
            const ws = await start;
            expect({ cwd: ws.cwd, branch: ws.branch }, named(c)).toEqual({ cwd: own, branch });
            expect(await markOf(repo, branch), named(c)).toBe(taskId);
          } else {
            const ws = await start.catch(() => null);
            if (ws) expect(ws.branch, named(c)).not.toBe(branch);
            expect(await markOf(repo, branch), named(c)).toBe(
              c.claimed === "mark" ? OTHER_TASK : "",
            );
          }
          expect(await git(repo, ["rev-parse", `refs/heads/${branch}`]), named(c)).toBe(head);
          expect(await copyState(cwd), named(c)).toBe(before);
        }
      }),
    );
  });
});
