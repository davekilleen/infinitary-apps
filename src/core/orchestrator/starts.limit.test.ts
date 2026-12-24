/**
 * A start a time limit stopped before its crewmate began (`limitStarts.ts`;
 * docs/task-graph.md, "A start that passed a time limit"). Intent: "put it
 * back in line and retry up to three times, then tell the first mate". Each
 * case drives a real CrewSupervisor through the crew harness
 * (tests/helpers/crewHarness.ts) and reads the record, its timeline and the
 * first mate's wakes. The limit is the error the app's own git runner leaves.
 */
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { sessionCommitName } from "../workspace/commitName";
import { runGitProcess } from "../workspace/gitProcess";

fakeCrewTimersEachTest();

const RETURNED =
  "returned to the queue - it passed a time limit before its crewmate began; it tries again by itself";
const BRANCH_TAKEN = "a branch named 'fm/task-x' already exists";
const GAP_MS = 60_000;

/** What git's runner rejects with when `reason` ends it. */
const stoppedGit = (reason: unknown) =>
  runGitProcess("git", ["fetch", "origin"], {
    env: {},
    maxBuffer: 1024,
    signal: AbortSignal.abort(reason),
  }).then(
    () => new Error("The stopped git ran."),
    (caught: Error) => caught,
  );
const limit = () => stoppedGit(new DOMException("The operation timed out.", "TimeoutError"));

async function queuedTask(extras: Parameters<typeof setup>[1] = {}) {
  const ctx = setup(fakeCrewmate(), extras);
  const { taskId } = await ctx.supervisor.intake.commission({
    title: "Queued",
    intent: intentOf("do the thing"),
    startAfter: { at: Date.now() - 1 },
  });
  const make = vi.mocked(ctx.workspace.createTaskWorktree);
  return {
    ...ctx,
    taskId,
    make,
    sweep: () => ctx.supervisor.starts.dispatchQueuedTask(taskId),
    failedWakes: () => ctx.ops.filter((op) => op.includes("could not start")),
    returns: () => ctx.tasks.timeline(taskId).filter((event) => event.text === RETURNED).length,
  };
}

describe("a start that passed a time limit", () => {
  it("goes back in line without a word to the first mate, waits a minute, and starts by itself", async () => {
    const h = await queuedTask();
    h.make.mockRejectedValueOnce(await limit());
    await h.sweep();
    expect(h.tasks.get(h.taskId)).toMatchObject({
      status: "open",
      gate: null,
      startedAt: null,
      startNotice: null,
      startPolicy: "when-ready",
    });
    expect(h.returns()).toBe(1);
    expect(h.tasks.graph.listReady().map((ready) => ready.id)).toContain(h.taskId);
    // A sweep inside the minute leaves it, so a busy minute spends one try.
    await vi.advanceTimersByTimeAsync(GAP_MS / 2);
    await h.sweep();
    expect(h.make).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(GAP_MS / 2);
    await h.sweep();
    await tick();
    expect(h.make).toHaveBeenCalledTimes(2);
    expect(h.tasks.get(h.taskId)?.status).toBe("active");
    expect(h.failedWakes()).toEqual([]);
  });

  // Reported: starts became Could not start with "The operation was aborted", the
  // words git's runner gives a stop, when the commit name's own limit passed.
  it("tries again when the limit passed while its conversation opened, reading the commit name", async () => {
    const read = vi.fn((cwd: string, taskId: string) =>
      sessionCommitName(cwd, { taskId }, () => null),
    );
    const h = await queuedTask({ commitName: read });
    const passed = AbortSignal.abort(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );
    const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(passed);
    try {
      await h.sweep();
    } finally {
      clock.mockRestore();
    }
    await expect(read.mock.results[0]?.value).rejects.toThrow(/^The operation was aborted$/);
    expect(h.sessionSpecs).toHaveLength(0);
    expect(h.tasks.get(h.taskId)).toMatchObject({
      status: "open",
      startNotice: null,
      startPolicy: "when-ready",
    });
    read.mockResolvedValue({ name: "Ada Lovelace", email: "ada@example.com" });
    await vi.advanceTimersByTimeAsync(GAP_MS);
    await h.sweep();
    await tick();
    expect(h.sessionSpecs).toHaveLength(1);
    expect(h.tasks.get(h.taskId)?.status).toBe("active");
    expect(h.failedWakes()).toEqual([]);
  });

  it("tells the first mate once, after three retries passed one too", async () => {
    const h = await queuedTask();
    h.make.mockRejectedValue(await limit());
    await h.sweep();
    for (let retry = 1; retry <= 3; retry++) {
      expect(h.failedWakes()).toEqual([]);
      await vi.advanceTimersByTimeAsync(GAP_MS);
      await h.sweep();
    }
    expect(h.make).toHaveBeenCalledTimes(4);
    expect(h.returns()).toBe(3);
    expect(h.tasks.get(h.taskId)).toMatchObject({ status: "open", startPolicy: "on-request" });
    expect(h.tasks.get(h.taskId)?.startNotice).toContain(
      "it passed a time limit on each of 4 tries",
    );
    expect(h.failedWakes()).toHaveLength(1);
    expect(h.failedWakes()[0]).toContain("it passed a time limit on each of 4 tries");
  });

  it("tries at once when someone asks for it, with every retry ahead of it", async () => {
    const h = await queuedTask();
    h.make.mockRejectedValue(await limit());
    await h.sweep();
    await vi.advanceTimersByTimeAsync(GAP_MS);
    await h.sweep();
    await h.supervisor.starts.startQueuedNow(h.taskId);
    await tick();
    expect(h.make).toHaveBeenCalledTimes(3);
    for (let retry = 1; retry <= 2; retry++) {
      await vi.advanceTimersByTimeAsync(GAP_MS);
      await h.sweep();
    }
    // Five tries in all, and the asked one still has its third retry.
    expect(h.make).toHaveBeenCalledTimes(5);
    expect(h.failedWakes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(GAP_MS);
    await h.sweep();
    expect(h.failedWakes()).toHaveLength(1);
  });

  it("keeps a started backlog task's go across the retry", async () => {
    const h = await queuedTask();
    h.tasks.updateFields(h.taskId, { startPolicy: "on-request" }, "captain");
    h.make.mockRejectedValueOnce(await limit());
    await h.supervisor.starts.startQueuedNow(h.taskId, {
      audience: "captain",
      from: "task-card",
      direct: true,
    });
    await tick();
    expect(h.tasks.get(h.taskId)).toMatchObject({ status: "open", startPolicy: "when-ready" });
    await vi.advanceTimersByTimeAsync(GAP_MS);
    await h.sweep();
    await tick();
    expect(h.tasks.get(h.taskId)?.status).toBe("active");
  });

  it.each([
    ["any other failure", async () => new Error(BRANCH_TAKEN)],
    ["a stop someone asked for", () => stoppedGit(undefined)],
  ])("does not retry %s", async (_what, failure) => {
    const h = await queuedTask();
    h.make.mockRejectedValueOnce(await failure());
    await h.sweep();
    expect(h.returns()).toBe(0);
    expect(h.tasks.get(h.taskId)?.startPolicy).toBe("on-request");
    expect(h.failedWakes()).toHaveLength(1);
  });

  // A review's start prepares outside the task's own start, so its limit can pass before that begins.
  it("puts a review back in line when the limit passed before its own start began", async () => {
    const h = await queuedTask();
    h.tasks.create({
      id: "review",
      title: "Review",
      prompt: "read it",
      repoId: null,
      status: "active",
    });
    const caught = await limit();
    await h.supervisor.starts.startTaskBehind("review", "Review", () => Promise.reject(caught));
    expect(h.tasks.get("review")).toMatchObject({
      status: "open",
      startNotice: null,
      startPolicy: "when-ready",
    });
    expect(h.failedWakes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(GAP_MS);
    await h.supervisor.starts.dispatchQueuedTask("review");
    await tick();
    expect(h.tasks.get("review")?.status).toBe("active");
  });
});
