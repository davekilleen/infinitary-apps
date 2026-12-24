/**
 * A close answers once it is saved and removes the working copy afterwards
 * (#2671: closes held first mate turns for as long as removals were behind),
 * keeping what a close promised while it waited: work is saved before its
 * copy goes, a failed removal is reported, and nobody builds on work that is
 * not saved yet.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { gitRepo } from "../../../tests/helpers/crewHarnessGit";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

vi.setConfig({ testTimeout: 20_000 });

/** An idle task with an uncommitted edit, whose removal runs only when the test lets it. */
async function idleTaskWithEdit(repo: ReturnType<typeof gitRepo>) {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, { realWorkspace: true, crewmates: [fakeCrewmate()] });
  const { repo: view } = await h.repos.setup({ kind: "adopt", path: repo.dir, name: repo.name });
  const { taskId, started } = await h.supervisor.intake.commission({
    title: "Read the meter",
    intent: intentOf("Read the meter."),
    repoId: view.id,
  });
  await started;
  await tick();
  crewmate.finishPrompt();
  await tick();
  const workspace = h.realWorkspace;
  if (!workspace) throw new Error("The harness made no real workspace.");
  const copy = h.tasks.get(taskId)?.worktreeDir as string;
  writeFileSync(join(copy, "meter.txt"), "42 kWh\n");
  const remove = workspace.retireTaskWorktree.bind(workspace);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const removal = vi.spyOn(workspace, "retireTaskWorktree").mockImplementation(async (...args) => {
    await held;
    return remove(...args);
  });
  return { ...h, workspace, repoId: view.id, taskId, copy, release, removal };
}

describe("a close and its working copy's removal", () => {
  it("answers while the copy is still there, then saves its edits and removes it", async () => {
    const repo = gitRepo();
    try {
      const h = await idleTaskWithEdit(repo);
      expect(await h.supervisor.settling.settle.settleTask(h.taskId, "discard", true)).toBe(
        "Discarded.",
      );
      expect(h.tasks.get(h.taskId)).toMatchObject({ status: "dropped", workspaceState: "present" });
      expect(existsSync(h.copy)).toBe(true);

      const drained = h.supervisor.settling.closing.workspaceRetirementsSettled();
      h.release();
      await drained;
      expect(existsSync(h.copy)).toBe(false);
      expect(h.tasks.get(h.taskId)?.workspaceState).toBe("removed");
      expect(
        execFileSync(
          "git",
          ["-C", repo.dir, "show", `refs/infinitary/kept/${h.taskId}:meter.txt`],
          { encoding: "utf8" },
        ),
      ).toBe("42 kWh\n");
      await h.supervisor.disposeAll();
    } finally {
      repo.dispose();
    }
  });

  it("refuses to drop the closed task again while its removal runs, so nothing unsaved is thrown away", async () => {
    const repo = gitRepo();
    try {
      const h = await idleTaskWithEdit(repo);
      const forced = vi.spyOn(h.workspace, "removeTaskWorktree");
      await h.supervisor.settling.settle.settleTask(h.taskId, "discard", true);
      expect(await h.supervisor.settling.settle.settleTask(h.taskId, "discard", true)).toContain(
        "the save and removal of its working copy is already in progress",
      );
      expect(forced).not.toHaveBeenCalled();
      expect(existsSync(join(h.copy, "meter.txt"))).toBe(true);
      const removed = h.supervisor.settling.closing.finishWorkspaceRetirement(h.taskId);
      h.release();
      await removed;
      await h.supervisor.disposeAll();
    } finally {
      repo.dispose();
    }
  });

  it("says on the record and in Activity that a removal failed after the answer", async () => {
    const repo = gitRepo();
    try {
      const h = await idleTaskWithEdit(repo);
      h.removal.mockRejectedValue(new Error("EBUSY: resource busy or locked"));
      expect(await h.supervisor.settling.settle.settleTask(h.taskId, "discard", true)).toBe(
        "Discarded.",
      );
      await vi.waitFor(() => expect(h.supervisor.settling.closing.retiring(h.taskId)).toBe(false));
      expect(h.tasks.timeline(h.taskId)).toContainEqual(
        expect.objectContaining({
          text: "its working copy could not be removed; the app tries again when it next starts",
          feed: true,
          data: expect.objectContaining({ removalFailed: "EBUSY: resource busy or locked" }),
        }),
      );
      // Still recorded as there, which is what the next start's pass looks for.
      expect(h.tasks.get(h.taskId)?.workspaceState).toBe("present");
      await h.supervisor.disposeAll();
    } finally {
      repo.dispose();
    }
  });

  it("starts a task that branches from the closed one only once its edits are saved", async () => {
    const repo = gitRepo();
    try {
      const h = await idleTaskWithEdit(repo);
      await h.supervisor.settling.settle.settleTask(h.taskId, "discard", true);
      const next = await h.supervisor.intake.commission({
        title: "Ship the meter reading",
        intent: intentOf("Ship the reading."),
        repoId: h.repoId,
        shape: { branch_from: h.taskId },
      });
      for (let turn = 0; turn < 5; turn++) await tick();
      expect(h.tasks.get(next.taskId)?.worktreeDir).toBeFalsy();

      h.release();
      await next.started;
      await vi.waitFor(() => expect(h.tasks.get(next.taskId)?.worktreeDir).toBeTruthy());
      const copy = h.tasks.get(next.taskId)?.worktreeDir as string;
      await vi.waitFor(() =>
        expect(readFileSync(join(copy, "meter.txt"), "utf8")).toBe("42 kWh\n"),
      );
      await h.supervisor.disposeAll();
    } finally {
      repo.dispose();
    }
  });
});
