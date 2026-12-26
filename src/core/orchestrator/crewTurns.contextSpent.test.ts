/**
 * A crewmate whose fresh conversation overflows the model's context too
 * (a user report: a task stayed stuck for good after its second "This
 * request exceeds the context window", every wake failed the same way, and
 * only a replacement task got it going). The expected behavior: its next
 * wake opens a new conversation instead of sending into the full one, the
 * first mate can restart it with update_task unstick restart, and the words
 * the first mate and the captain read say the conversation is replaced.
 * Each case drives a real CrewSupervisor through the crew harness.
 */
import { describe, expect, it, vi } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
} from "../../../tests/helpers/crewHarness";
import {
  idleLadderHarness,
  minutes,
  settle,
  wakesThroughInbox,
} from "../../../tests/helpers/idleLadderHarness";
import { ANTIGRAVITY_ACCOUNT_SWITCHED } from "../antigravity/antigravitySession";
import { SUPERVISOR_STEER } from "./crewRuntime";

fakeCrewTimersEachTest();

/** The refusal the report saw on each failed turn, as a custom connection words it. */
const OVERFLOW = "This request exceeds the context window. Shorten it before trying again.";

/** One turn ending as Pi ends it after its own overflow compact-and-retry failed. */
async function overflow(crewmate: FakeCrewmate, taskId: string): Promise<void> {
  crewmate.emit({ type: "turn_failed", taskId, error: OVERFLOW, contextOverflow: true });
  crewmate.emit({ type: "turn_end", taskId });
  crewmate.finishPrompt();
  await settle();
  await vi.advanceTimersByTimeAsync(80);
}

/** Every turn and steer a conversation was handed. */
const heard = (crewmate: FakeCrewmate) =>
  crewmate.promptCalls.length + crewmate.steer.mock.calls.length;

describe("a crewmate whose fresh conversation overflows too", () => {
  const { clock, clockedSetup } = idleLadderHarness();

  /** The report's state: the first overflow recovered, the fresh conversation's first turn overflowed. */
  async function twiceOverflowed() {
    const first = fakeCrewmate();
    const fresh = fakeCrewmate({
      sessionId: "s2",
      resume: { backend: "pi", sessionFile: "/tmp/s2.jsonl" },
    });
    const third = fakeCrewmate({
      sessionId: "s3",
      resume: { backend: "pi", sessionFile: "/tmp/s3.jsonl" },
    });
    const h = wakesThroughInbox(clockedSetup(first, { crewmates: [fresh, third] }));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Read the big logs",
      intent: intentOf("read every log part and report"),
    });
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(1));
    await overflow(first, taskId);
    await vi.waitFor(() => expect(fresh.promptCalls).toHaveLength(1));
    await overflow(fresh, taskId);
    const overflowWakes = () => h.ops.filter((line) => line.includes(OVERFLOW));
    return { ...h, first, fresh, third, taskId, overflowWakes };
  }

  /** The wake went to a third conversation that opened fresh, and none into the full one. */
  async function openedThird(h: Awaited<ReturnType<typeof twiceOverflowed>>, before: number) {
    await vi.waitFor(() => expect(h.sessionSpecs).toHaveLength(3));
    const opened = h.sessionSpecs[2]?.shape;
    expect(opened?.turns === "rolling" && opened.record.resume).toBeUndefined();
    await vi.waitFor(() => expect(h.third.promptCalls).toHaveLength(1));
    expect(heard(h.fresh)).toBe(before);
    expect(h.fresh.dispose).toHaveBeenCalled();
  }

  it("tells the first mate its conversation is replaced, with the restart it can use", async () => {
    const h = await twiceOverflowed();
    const told = h.overflowWakes();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("new conversation");
    expect(told[0]).toContain("unstick restart");
    expect(told[0]).not.toContain("you can retry");
  });

  it("opens a new conversation for a check result instead of sending into the full one", async () => {
    const h = await twiceOverflowed();
    const before = heard(h.fresh);
    await h.supervisor.steer.steerInternal(h.taskId, "Checks passed.", SUPERVISOR_STEER);
    await settle();
    await openedThird(h, before);
    expect(h.third.promptCalls[0]).toContain("Checks passed.");
    expect(h.overflowWakes()).toHaveLength(1);
  });

  it("opens a new conversation for a background job's result", async () => {
    const h = await twiceOverflowed();
    const before = heard(h.fresh);
    h.supervisor.watch.deliverJobResult(h.taskId, "[job] the background wait ended");
    await settle();
    await openedThird(h, before);
    expect(h.third.promptCalls[0]).toContain("the background wait ended");
  });

  it("opens a new conversation for the captain's reply under a crewmate card", async () => {
    const h = await twiceOverflowed();
    h.supervisor.cards.put({
      id: "card-which-folder",
      taskId: h.taskId,
      author: "crewmate",
      title: "Which log folder should the report cover?",
      body: "<p>The first folder, or both.</p>",
      meta: "crew",
      status: "ready",
      priority: 10,
      createdAt: Date.now(),
      actions: [
        { id: "both", label: "Both folders", default: true },
        { id: "first", label: "The first folder" },
      ],
    });
    await settle();
    const before = heard(h.fresh);
    h.supervisor.cardActions.replyToCard("card-which-folder", "Why not just the first?");
    await settle();
    await openedThird(h, before);
    expect(h.third.promptCalls[0]).toContain("Why not just the first?");
  });

  it("opens a new conversation for the captain's answer on a crewmate card", async () => {
    const h = await twiceOverflowed();
    h.supervisor.cards.put({
      id: "card-which-folder",
      taskId: h.taskId,
      author: "crewmate",
      title: "Which log folder should the report cover?",
      body: "<p>The first folder, or both.</p>",
      meta: "crew",
      status: "ready",
      priority: 10,
      createdAt: Date.now(),
      actions: [
        { id: "both", label: "Both folders", default: true },
        { id: "first", label: "The first folder" },
      ],
    });
    await settle();
    const before = heard(h.fresh);
    h.supervisor.cardActions.act("card-which-folder", "both");
    await settle();
    await openedThird(h, before);
  });

  it("says on the stall card that the conversation is replaced, and its Nudge opens a new one", async () => {
    const h = await twiceOverflowed();
    const idleSince = h.tasks.get(h.taskId)?.idleSince ?? clock.now;
    for (const step of [10, 20, 50, 80]) {
      clock.now = idleSince + minutes(step);
      h.supervisor.watch.reconcileIdle(clock.now);
      await settle();
      await vi.advanceTimersByTimeAsync(80);
    }
    const stall = h.supervisor.cards.get(`card-stall-${h.taskId}`);
    expect(stall?.body).toContain("the conversation grew too long for the model");
    expect(stall?.body).toContain("new conversation");
    expect(stall?.body).not.toContain("try again");
    const before = heard(h.fresh);
    h.supervisor.cardActions.act(`card-stall-${h.taskId}`, "nudge");
    await settle();
    await openedThird(h, before);
  });

  it("lets the first mate restart it with update_task unstick restart", async () => {
    const h = await twiceOverflowed();
    const before = heard(h.fresh);
    const answer = await h.supervisor.turns.unstick(h.taskId, "restart");
    expect(answer.ok).toBe(true);
    await openedThird(h, before);
  });
});

describe("a crewmate whose Antigravity account changed on its computer", () => {
  const { clockedSetup } = idleLadderHarness();

  it("reopens proactively through CrewSessions before sending the next turn, carrying the brief and reparked message", async () => {
    let switched = false;
    const first = fakeCrewmate({
      sessionId: "agy-old",
      resume: { backend: "antigravity", sessionId: "agy-old" },
    });
    first.needsAccountRestart = () => switched;
    const fresh = fakeCrewmate({
      sessionId: "agy-new",
      resume: { backend: "antigravity", sessionId: "agy-new" },
    });
    const h = wakesThroughInbox(clockedSetup(first, { crewmates: [fresh] }));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Fix stale Antigravity session",
      intent: intentOf("verify the task brief carries across account switch"),
    });
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(1));
    await endTurn(first, taskId, "Turn 1 on old account.");

    switched = true;
    await h.supervisor.steer.steerCrewmate(taskId, "Continue on the new Google account.");
    await vi.waitFor(() => expect(fresh.promptCalls).toHaveLength(1));

    // Old session was disposed without receiving the second turn.
    expect(first.promptCalls).toHaveLength(1);
    expect(first.dispose).toHaveBeenCalled();
    // Fresh session opened without resuming the old account's conversation.
    const reopened = h.sessionSpecs[1]?.shape;
    expect(reopened?.turns === "rolling" && reopened.record.resume).toBeUndefined();
    expect(reopened?.turns === "rolling" && reopened.record.fresh).toBe(true);
    // The new conversation received the restart wake, task brief, and full reparked steer.
    const prompt = fresh.promptCalls[0] ?? "";
    expect(prompt).toContain("Your conversation has restarted");
    expect(prompt).toContain("verify the task brief carries across account switch");
    expect(prompt).toContain("Continue on the new Google account.");
  });

  it("recovers reactively through CrewSessions when a turn ends with ANTIGRAVITY_ACCOUNT_SWITCHED", async () => {
    const first = fakeCrewmate({
      sessionId: "agy-old-2",
      resume: { backend: "antigravity", sessionId: "agy-old-2" },
    });
    const fresh = fakeCrewmate({
      sessionId: "agy-new-2",
      resume: { backend: "antigravity", sessionId: "agy-new-2" },
    });
    const h = wakesThroughInbox(clockedSetup(first, { crewmates: [fresh] }));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Reactive Antigravity switch",
      intent: intentOf("carry on cleanly when spentUntil discovers a sign-in change"),
    });
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(1));
    await endTurn(first, taskId, "Turn 1 on old account.");

    await h.supervisor.steer.steerCrewmate(taskId, "Run the verification step.");
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(2));
    first.emit({ type: "turn_failed", taskId, error: ANTIGRAVITY_ACCOUNT_SWITCHED });
    first.emit({ type: "turn_end", taskId });
    first.finishPrompt();
    await settle();
    await vi.advanceTimersByTimeAsync(80);

    await vi.waitFor(() => expect(fresh.promptCalls).toHaveLength(1));
    expect(first.dispose).toHaveBeenCalled();
    expect(h.inbox.stuck(taskId)).toBeUndefined();
    // Clean recovery: no turn_failed broadcast and no failed timeline event.
    expect(h.events.filter((event) => event.type === "turn_failed")).toEqual([]);
    expect(h.tasks.timeline(taskId).filter((event) => event.kind === "failed")).toEqual([]);
    const prompt = fresh.promptCalls[0] ?? "";
    expect(prompt).toContain("Your conversation has restarted");
    expect(prompt).toContain("carry on cleanly when spentUntil discovers a sign-in change");
    expect(prompt).toContain("Run the verification step.");
  });

  it("lets a running turn finish cleanly after a mid-turn switch without reparking rows or starting an extra turn while idle", async () => {
    let switched = false;
    const first = fakeCrewmate({
      sessionId: "agy-midturn-1",
      resume: { backend: "antigravity", sessionId: "agy-midturn-1" },
    });
    first.needsAccountRestart = () => switched;
    const fresh = fakeCrewmate({
      sessionId: "agy-midturn-2",
      resume: { backend: "antigravity", sessionId: "agy-midturn-2" },
    });
    const h = wakesThroughInbox(clockedSetup(first, { crewmates: [fresh] }));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Mid-turn Antigravity switch",
      intent: intentOf("finish the running turn cleanly and reopen only on the next turn"),
    });
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(1));

    // Account changes while turn 1 is still running.
    switched = true;
    await endTurn(first, taskId, "Finished turn 1 cleanly.");

    // Consumed rows were acknowledged and no unsolicited extra turn started while idle.
    expect(h.inbox.pending(taskId)).toEqual([]);
    expect(first.dispose).not.toHaveBeenCalled();
    expect(fresh.promptCalls).toHaveLength(0);

    // Only when a subsequent turn arrives does it reopen in a fresh conversation.
    await h.supervisor.steer.steerCrewmate(taskId, "Next turn after idle.");
    await vi.waitFor(() => expect(fresh.promptCalls).toHaveLength(1));
    expect(first.dispose).toHaveBeenCalled();
    expect(first.promptCalls).toHaveLength(1);
    const prompt = fresh.promptCalls[0] ?? "";
    expect(prompt).toContain("Your conversation has restarted");
    expect(prompt).toContain("Next turn after idle.");
  });

  it("wakes the first mate with turn-failed when recoverAccountSwitch cannot open a new conversation", async () => {
    const first = fakeCrewmate({
      sessionId: "agy-fail-open",
      resume: { backend: "antigravity", sessionId: "agy-fail-open" },
    });
    const h = wakesThroughInbox(clockedSetup(first));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Failing Antigravity reopen",
      intent: intentOf("wake the first mate if reopening on the new account fails"),
    });
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(1));
    await endTurn(first, taskId, "Turn 1.");

    vi.spyOn(h.supervisor.sessions, "resumeTask").mockRejectedValueOnce(
      new Error("Antigravity is signed out"),
    );
    await h.supervisor.steer.steerCrewmate(taskId, "Trigger switch.");
    await vi.waitFor(() => expect(first.promptCalls).toHaveLength(2));
    first.emit({ type: "turn_failed", taskId, error: ANTIGRAVITY_ACCOUNT_SWITCHED });
    first.emit({ type: "turn_end", taskId });
    first.finishPrompt();
    await settle();
    await vi.advanceTimersByTimeAsync(80);

    await vi.waitFor(() =>
      expect(
        h.ops.some((line) =>
          line.includes("the Antigravity sign-in changed, and a new conversation could not open"),
        ),
      ).toBe(true),
    );
  });
});
