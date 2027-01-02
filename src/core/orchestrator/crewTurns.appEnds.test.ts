import { expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
} from "../../../tests/helpers/crewHarness";
import { deferred } from "../../../tests/helpers/deferred";
import { failTurn, idleLadderHarness, settle } from "../../../tests/helpers/idleLadderHarness";
import { INBOX_GRACE_MS, InboxStore } from "../storage/inboxStore";
import { SUPERVISOR_STEER } from "./crewRuntime";
import { recoverHomeInbox } from "./homeInbox";
import { startHomeJobs } from "./homeJobs";
import { Ticker } from "./ticker";
import { RESTART_REPLAY_NOTE, renderWake } from "./wakes";

// The captain's ask of 25 December 2026: after a restart, work it cut carries on by itself, and
// work somebody stopped stays stopped (docs/inbox.md, "A turn a quit or crash cut").
const carryOn = renderWake({ facts: { kind: "turn-resumed", stopped: "quit" } });
const notice = { facts: { kind: "away-copy-kept", computer: "Build Mac", here: true } } as const;
const JOB = { id: "bash_7", description: "pnpm build", taskType: "local_bash" };

fakeCrewTimersEachTest();
const { clock, hostClock, clockedSetup } = idleLadderHarness();

/** A crewmate whose first turn ended; `start` opens the app again on the same record. */
async function rested() {
  const worker = fakeCrewmate();
  const { supervisor, db, paths, workspace, cardStore, tasks, inbox } = clockedSetup(worker);
  const { taskId } = await supervisor.intake.commission({
    title: "Check the release checklist",
    intent: intentOf("Compare the packaging checklist with the last release."),
  });
  await settle();
  worker.finishPrompt();
  await settle();

  const start = async ({ crashed }: { crashed: boolean }) => {
    const crewmate = fakeCrewmate();
    const inbox = new InboxStore(db, { now: hostClock });
    recoverHomeInbox(inbox, tasks, { endedUnexpectedly: crashed });
    const jobs = startHomeJobs({ db, tasks, now: hostClock, onChange: () => {} });
    const supervisor = reboot(
      { paths, db, workspace },
      vi.fn(async () => crewmate),
      { now: hostClock, cardStore, inbox, jobEnds: jobs.jobEnds },
    );
    jobs.attachOwners({ firstmate: { notifyOp: vi.fn() }, supervisor, broadcastEvent: vi.fn() });
    const deliver = supervisor.watch.holdJobDeliveries();
    jobs.jobEnds.recover();
    deliver();
    await supervisor.watch.sweepInbox(clock.now);
    await settle();
    return { crewmate, inbox, supervisor };
  };
  return { worker, taskId, supervisor, inbox, tasks, start };
}

/** The crewmate carries on by itself, as its client does when a timer it set fires. */
async function ownTurn() {
  const crew = await rested();
  crew.worker.emit({ type: "continuation_started" });
  await settle();
  return crew;
}

it("carries on a turn the crewmate began by itself after a crash, and holds it after a second", async () => {
  const { taskId, start } = await ownTurn();
  const first = await start({ crashed: true });
  expect(first.crewmate.promptCalls).toEqual([carryOn]);

  clock.now += INBOX_GRACE_MS;
  const second = await start({ crashed: true });
  expect(second.crewmate.promptCalls).toEqual([]);
  expect(second.inbox.holds.stuck(taskId)?.crashes).toBe(2);
  await second.supervisor.disposeAll();
});

it("carries on after a crash once a temporary refusal to save the turn clears", async () => {
  const { worker, supervisor, inbox, start } = await rested();
  const ticker = new Ticker({ now: hostClock, timers: { repeat: () => 0, cancel: () => {} } });
  supervisor.watch.startWatchdog(ticker);
  vi.spyOn(inbox, "keepOwnTurn").mockImplementationOnce(() => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  });
  try {
    worker.emit({ type: "continuation_started" });
    await settle();
    clock.now += 60_000;
    await ticker.tick();
  } finally {
    supervisor.watch.stopWatchdog();
  }

  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([carryOn]);
  await next.supervisor.disposeAll();
});

it("carries it on after a quit when only a standing notice reached it", async () => {
  const { taskId, supervisor, start } = await ownTurn();
  await supervisor.steer.steerInternal(taskId, notice, SUPERVISOR_STEER);
  await supervisor.disposeAll();

  clock.now += INBOX_GRACE_MS;
  const next = await start({ crashed: false });
  expect(next.crewmate.promptCalls).toEqual([
    `${carryOn}\n\n${RESTART_REPLAY_NOTE}\n\n${renderWake(notice)}`,
  ]);
  await next.supervisor.disposeAll();
});

it("tells the crewmate its turn was cut beside the job end that began it, in one turn", async () => {
  const { worker, start } = await rested();
  worker.emit({ type: "background_work_changed", count: 1, tasks: [JOB] });
  worker.emit({
    type: "background_work_changed",
    count: 0,
    tasks: [{ ...JOB, ended: { status: "completed", summary: "built in 41 s" } }],
  });
  worker.emit({ type: "continuation_started" });
  await settle();

  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toHaveLength(1);
  expect(next.crewmate.promptCalls[0]?.startsWith(carryOn)).toBe(true);
  expect(next.crewmate.promptCalls[0]).toContain("built in 41 s");
  await next.supervisor.disposeAll();
});

it("carries nothing on once the turn ended by itself", async () => {
  const { worker, taskId, inbox, start } = await ownTurn();
  worker.emit({ type: "continuation_ended" });
  await settle();
  expect(inbox.inFlight(taskId)).toEqual([]);

  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([]);
  await next.supervisor.disposeAll();
});

it.each([
  ["Stop", "a crash", "interrupt", true],
  ["Stop", "a quit", "interrupt", false],
  ["Cancel", "a crash", "cancel", true],
] as const)(
  "%s holds after %s that came before its answer",
  async (_press, _end, mode, crashed) => {
    const { worker, taskId, supervisor, start } = await rested();
    worker.emit({ type: "background_work_changed", count: 1, tasks: [JOB] });
    worker.emit({ type: "continuation_started" });
    await settle();
    const answer = deferred<void>();
    vi.spyOn(worker, "abort").mockReturnValueOnce(answer.promise);
    const asked = supervisor.sessions.interruptCrewmate(taskId, mode);
    await settle();
    if (!crashed) {
      // The closing client answers the stop while the app is still going.
      const quitting = supervisor.disposeAll();
      answer.resolve();
      await quitting;
      await asked;
    }

    clock.now += INBOX_GRACE_MS;
    const next = await start({ crashed });
    expect(next.crewmate.promptCalls).toEqual([]);
    expect(next.inbox.allFor(taskId)).toEqual([]);
    await next.supervisor.disposeAll();
    answer.resolve();
    await asked;
  },
);

it.each(["Cancel", "Discard"] as const)(
  "%s still ends a self-started turn when the disk first refuses to retire its recovery row",
  async (action) => {
    const { taskId, worker, supervisor, inbox, tasks, start } = await ownTurn();
    const recovery = inbox.inFlight(taskId).map(({ id }) => id);
    expect(recovery).toHaveLength(1);
    const retire = vi.spyOn(inbox, "ack").mockImplementationOnce(() => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    });
    const dispose = vi.spyOn(worker, "dispose");
    const ticker = new Ticker({ now: hostClock, timers: { repeat: () => 0, cancel: () => {} } });
    supervisor.watch.startWatchdog(ticker);
    try {
      if (action === "Cancel") await supervisor.sessions.interruptCrewmate(taskId, "cancel");
      else await supervisor.settling.settle.settleTask(taskId, "discard", true, "captain");
      expect(retire).toHaveBeenCalledWith(recovery);
      clock.now += 60_000;
      await ticker.tick();
      await settle();
    } finally {
      supervisor.watch.stopWatchdog();
    }
    expect(dispose).toHaveBeenCalledOnce();
    expect(tasks.get(taskId)).toMatchObject({
      status: "dropped",
      closedReason: action === "Cancel" ? "cancelled" : "discarded",
    });

    const next = await start({ crashed: true });
    expect(next.crewmate.promptCalls).toEqual([]);
    await next.supervisor.disposeAll();
  },
);

it("delivers a message the stopped turn had not read, and only that", async () => {
  const { worker, taskId, supervisor, start } = await ownTurn();
  const words = "Compare the checksum with the published manifest too.";
  await supervisor.steer.steerCrewmate(taskId, words);
  const answer = deferred<void>();
  vi.spyOn(worker, "abort").mockReturnValueOnce(answer.promise);
  const asked = supervisor.sessions.interruptCrewmate(taskId, "interrupt");
  await settle();

  clock.now += INBOX_GRACE_MS;
  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([`${RESTART_REPLAY_NOTE}\n\n${words}`]);
  await next.supervisor.disposeAll();
  answer.resolve();
  await asked;
});

it("carries the turn on when its stop failed before the crash", async () => {
  const { worker, taskId, supervisor, start } = await ownTurn();
  vi.spyOn(worker, "abort").mockRejectedValueOnce(new Error("The client refused the interrupt."));
  await expect(supervisor.sessions.interruptCrewmate(taskId, "interrupt")).rejects.toThrow(
    "The client refused the interrupt.",
  );

  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([carryOn]);
  await next.supervisor.disposeAll();
});

it("carries the turn on when Switch now stopped it for another model", async () => {
  const { worker, taskId, supervisor, start } = await ownTurn();
  const answer = deferred<void>();
  vi.spyOn(worker, "abort").mockReturnValueOnce(answer.promise);
  const asked = supervisor.steer.interruptFromCrewmateTab(taskId, { switching: true });
  await settle();

  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([carryOn]);
  await next.supervisor.disposeAll();
  answer.resolve();
  await asked;
});

it("keeps a message that goes again after the stopped turn failed at its provider", async () => {
  const { worker, taskId, supervisor, start } = await rested();
  const words = "Compare the checksum with the published manifest too.";
  await supervisor.steer.steerCrewmate(taskId, words);
  await settle();
  await supervisor.sessions.interruptCrewmate(taskId, "interrupt");
  await failTurn(worker, taskId);
  clock.now += 10 * INBOX_GRACE_MS;
  const served = worker.promptCalls.length;
  await supervisor.watch.sweepInbox(clock.now);
  await settle();
  expect(worker.promptCalls).toHaveLength(served + 1);

  clock.now += INBOX_GRACE_MS;
  const next = await start({ crashed: true });
  expect(next.crewmate.promptCalls).toEqual([`${RESTART_REPLAY_NOTE}\n\n${words}`]);
  await next.supervisor.disposeAll();
});

it.each([
  [
    "a discard",
    ({ supervisor, taskId }) =>
      supervisor.settling.settle.settleTask(taskId, "discard", true, "captain"),
  ],
  ["a purge of every task", ({ supervisor }) => supervisor.purgeAllTasks()],
  [
    "a fresh try after a rejected one",
    ({ supervisor, tasks, taskId }) =>
      supervisor.intake.commission({
        title: "Check the release checklist again",
        intent: intentOf("Compare every line of the checklist this time."),
        shape: { escalate_from: tasks.get(taskId)?.key ?? "" },
      }),
  ],
] satisfies [string, (crew: Awaited<ReturnType<typeof rested>>) => Promise<unknown>][])(
  "does not start a turn again that %s was ending at the crash",
  async (_ending, end) => {
    const crew = await ownTurn();
    const answer = deferred<void>();
    const abort = vi.spyOn(crew.worker, "abort").mockReturnValueOnce(answer.promise);
    const ending = end(crew);
    await vi.waitFor(() => expect(abort).toHaveBeenCalled());

    const next = await crew.start({ crashed: true });
    expect(next.crewmate.promptCalls).not.toContain(carryOn);
    await next.supervisor.disposeAll();
    answer.resolve();
    await ending;
  },
);
