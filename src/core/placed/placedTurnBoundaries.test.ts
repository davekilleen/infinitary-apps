import { rmSync } from "node:fs";
import { join } from "node:path";
import type { PlacedEventRecord, PlacedState } from "@shared/work";
import { afterEach, expect, it, vi } from "vitest";
import type { PlacedHome } from "../../../tests/helpers/placedHome";
import { gate, model, placedWorldHooks, stops, world } from "../../../tests/helpers/placedWorld";
import {
  scriptedClaudeCleanup,
  scriptedClaudeWorld,
} from "../../../tests/helpers/scriptedClaudeContract";
import { PlacedTasks } from "../helper/placedTasks";
import { crewmatePlacedDir } from "../paths";
import { TaskTimeline } from "../tasks/taskTimeline";
import { PlacedLedger } from "./placedLedger";
import { PlacedSession } from "./placedSession";

vi.setConfig({ testTimeout: 10_000 });

const hour = 60 * 60 * 1000;
let ahead = hour;
placedWorldHooks({
  now: () => Date.now() + ahead,
  reset: () => {
    ahead = hour;
  },
});

// A spy left on a class would be what the next case wraps, and call itself.
afterEach(() => void vi.restoreAllMocks());

function measurements(home: PlacedHome, task: string) {
  return home.tasks
    .eventsOfKinds(task, ["note"])
    .flatMap(({ at, data }) =>
      data?.placedTurnBoundary ? [{ at, boundary: data.placedTurnBoundary }] : [],
    );
}

it("keeps the worker's numbered start and end across a home restart without publishing activity (task timing audit)", async () => {
  const work = await world();
  const home = work.home();
  const task = "repair-footer-link";
  const received = new Map<number, PlacedEventRecord>();
  const answer = home.placed.answer.bind(home.placed);
  const tap = vi.spyOn(home.placed, "answer").mockImplementation((async (
    device,
    channel,
    request,
  ) => {
    if (channel === "inf:work:events" && "events" in request && request.task === task) {
      for (const record of request.events) {
        if (record.event.type === "turn_started" || record.event.type === "turn_ended")
          received.set(record.seq, record);
      }
    }
    return answer(device, channel, request);
  }) as typeof home.placed.answer);
  try {
    model([{ text: "Fixed the footer link." }]);
    await work.start(task);
    await expect.poll(() => home.tasks.get(task)?.outcome).toBe("Fixed the footer link.");
  } finally {
    tap.mockRestore();
  }
  const [start, end] = [...received.values()];
  expect([...received.values()].map(({ event }) => event.type)).toEqual([
    "turn_started",
    "turn_ended",
  ]);
  if (start?.event.type !== "turn_started" || end?.event.type !== "turn_ended")
    throw new Error("The worker did not send both boundaries.");
  // The name its session is matched by, as the home recorded the conversation it opened.
  const conversation = home.tasks.archive.recordedSessions(task)[0]?.conversation;
  if (!conversation) throw new Error("The home recorded no conversation.");
  const stay = home.tasks.placement.stayOf(task).stay;
  const earliest = home.tasks.get(task)?.createdAt ?? 0;
  expect(end.at).toBeLessThan(earliest);
  const expected = [
    {
      at: start.at,
      boundary: {
        computer: work.deviceId,
        stay,
        sequence: start.seq,
        type: "turn_started",
        turn: 1,
      },
    },
    {
      at: end.at,
      boundary: {
        computer: work.deviceId,
        stay,
        sequence: end.seq,
        type: "turn_ended",
        turn: 1,
        conversation,
        outcome: "done",
      },
    },
  ];
  expect(measurements(home, task)).toEqual(expected);
  const before = home.tasks.boardSeq();
  home.tasks.turns.keepPlacedBoundary(
    task,
    { computer: work.deviceId, stay, sequence: end.seq, at: end.at },
    end.event,
  );
  expect(measurements(home, task)).toEqual(expected);
  expect(home.tasks.boardSeq()).toBe(before);
  const timeline = new TaskTimeline({ tasks: home.tasks });
  const ids = home.tasks
    .eventsOfKinds(task, ["note"])
    .filter(({ data }) => data?.placedTurnBoundary)
    .map(({ id }) => id);
  expect(
    timeline
      .sources(task)
      .some(({ record }) => record?.source === "task-event" && ids.includes(record.event.id)),
  ).toBe(false);
  for (const id of ids)
    expect(timeline.expand(task, `task-event:${id}`).status).toBe("unavailable");
  const published = home.db
    .prepare("SELECT at, text FROM v_task_events_v1 WHERE task_id = ?")
    .all(task);
  expect(published).not.toEqual(expect.arrayContaining([{ at: start.at, text: "" }]));
  expect(published).not.toEqual(expect.arrayContaining([{ at: end.at, text: "" }]));
  await work.restartHome(undefined, (fresh) => expect(measurements(fresh, task)).toEqual(expected));
});

/** Each boundary kept, as its type and the outcome an ending names. */
function kept(home: PlacedHome, task: string): string[] {
  return measurements(home, task).map(({ boundary }) => {
    const { type, outcome } = boundary as { type: string; outcome?: string };
    return outcome ? `${type}: ${outcome}` : type;
  });
}

it("keeps a turn its provider refused as failed (the ask to tell verified work apart)", async () => {
  const work = await world();
  const task = "refused-turn";
  model([{ refuse: "The request was refused." }]);
  await work.start(task);
  await expect
    .poll(() => kept(work.home(), task).slice(0, 3))
    .toEqual(["turn_started", "turn_failed", "turn_ended: failed"]);
});

it.each([
  { ending: "done", expected: ["continuation_started", "continuation_ended: done"] },
  {
    ending: "failed",
    expected: ["continuation_started", "turn_failed", "continuation_ended: failed"],
  },
  { ending: "interrupted", expected: ["continuation_started", "continuation_ended: interrupted"] },
] as const)(
  "keeps a continuation that ended $ending with the worker's times (the ask to tell verified work apart)",
  async ({ ending, expected }) => {
    const claude = await scriptedClaudeWorld();
    stops.push(scriptedClaudeCleanup);
    const work = await world(undefined, { claude });
    const task = `continuation-${ending}`;
    const sent = new Map<number, number>();
    let failureTaken = false;
    const old = work.home();
    const answer = old.placed.answer.bind(old.placed);
    vi.spyOn(old.placed, "answer").mockImplementation((async (device, channel, request) => {
      if (channel !== "inf:work:events" || !("events" in request))
        return answer(device, channel, request);
      for (const { seq, at } of request.events) sent.set(seq, at);
      const end = request.events.findIndex(({ event }) => event.type === "continuation_ended");
      if (ending !== "failed" || end === -1) return answer(device, channel, request);
      // The home quits after it hears the failure and before it hears the end.
      if (end > 0)
        await answer(device, channel, { ...request, events: request.events.slice(0, end) });
      failureTaken = true;
      return new Promise(() => {});
    }) as typeof old.placed.answer);
    try {
      claude.answer({ text: "The background check started." });
      await work.start(task);
      await expect.poll(() => old.tasks.get(task)?.activity).toBe("idle");
      const before = kept(old, task);
      expect(before).toEqual(["turn_started", "turn_ended: done"]);
      claude.answer(
        ending === "done"
          ? { text: "The background check passed." }
          : ending === "failed"
            ? { refuse: 403 }
            : "hang",
      );
      claude.continueTurn();
      if (ending === "failed") {
        await expect.poll(() => failureTaken).toBe(true);
        expect(kept(old, task).slice(before.length)).toEqual([
          "continuation_started",
          "turn_failed",
        ]);
        await work.restartHome();
      } else if (ending === "interrupted") {
        await expect.poll(() => old.tasks.get(task)?.activity).toBe("running");
        claude.answer({ text: "Picked the background check up again." });
        await work.restartComputer();
      }
      await expect
        .poll(() => kept(work.home(), task).slice(before.length, before.length + expected.length))
        .toEqual(expected);
      const rows = measurements(work.home(), task).slice(0, before.length + expected.length);
      for (const { at, boundary } of rows)
        expect(at).toBe(sent.get((boundary as { sequence: number }).sequence));
    } finally {
      claude.endClient();
    }
  },
);

// The ask: verified work apart from the rest. By the time an end told after a restart is kept, the
// home can hold another conversation, whose turns it says nothing of.
it("names the conversation a cut continuation ran in, though the home has another open when it hears the end", async () => {
  const claude = await scriptedClaudeWorld();
  stops.push(scriptedClaudeCleanup);
  const work = await world(undefined, { claude });
  const task = "replaced-conversation";
  const replacement = "b7a4e1d9-2c43-4d0f-8a6e-51c1f0a9d3e8";
  const home = work.home();
  let session: PlacedSession | undefined;
  const take = PlacedSession.prototype.take;
  vi.spyOn(PlacedSession.prototype, "take").mockImplementation(function (
    this: PlacedSession,
    ...given
  ) {
    session = this;
    return take.apply(this, given);
  });
  let state: PlacedState | undefined;
  let openThen: string | undefined;
  const answer = home.placed.answer.bind(home.placed);
  vi.spyOn(home.placed, "answer").mockImplementation((async (device, channel, request) => {
    if (channel === "inf:work:events" && "events" in request)
      for (const { event } of request.events) {
        if (event.type === "turn_ended") state ??= event.state;
        if (event.type !== "continuation_ended" || openThen || !state) continue;
        // The home opened another conversation there before it keeps this end.
        session?.reopened({ ...state, resume: replacement });
        openThen = session?.resumeToken();
      }
    return answer(device, channel, request);
  }) as typeof home.placed.answer);
  try {
    claude.answer({ text: "The background check started." });
    await work.start(task);
    await expect.poll(() => home.tasks.get(task)?.activity).toBe("idle");
    const ran = home.tasks.archive.recordedConversation(task);
    if (!ran) throw new Error("The home recorded no conversation.");
    claude.answer("hang");
    claude.continueTurn();
    await expect.poll(() => home.tasks.get(task)?.activity).toBe("running");
    claude.answer({ text: "Picked the background check up again." });
    await work.restartComputer();
    const cut = () =>
      measurements(home, task).flatMap(({ boundary }) => {
        const { type, conversation, outcome } = boundary as Record<string, unknown>;
        return type === "continuation_ended" ? [{ conversation, outcome }] : [];
      });
    await expect.poll(() => cut()[0]).toEqual({ conversation: ran, outcome: "interrupted" });
    expect(openThen).toBe(replacement);
  } finally {
    claude.endClient();
  }
});

it.each([
  { stopped: "paused for its computer's update", restart: false },
  { stopped: "paused for its computer's update", restart: true },
  { stopped: "interrupted", restart: false },
  { stopped: "interrupted", restart: true },
] as const)(
  "settles a turn $stopped, though its worker says it is done, home restarted before its end: $restart (the ask to tell verified work apart)",
  async ({ stopped, restart }) => {
    const work = await world();
    const task = "stopped-turn";
    const old = work.home();
    const held = gate();
    stops.push(held.open);
    model([{ text: "Reading the footer.", held: held.held }]);
    let endSent = false;
    const answer = old.placed.answer.bind(old.placed);
    vi.spyOn(old.placed, "answer").mockImplementation((async (device, channel, request) => {
      if (!restart || channel !== "inf:work:events" || !("events" in request))
        return answer(device, channel, request);
      const end = request.events.findIndex(({ event }) => event.type === "turn_ended");
      if (end === -1) return answer(device, channel, request);
      // The home quits before it hears the end.
      endSent = true;
      return new Promise(() => {});
    }) as typeof old.placed.answer);
    await work.start(task);
    await expect.poll(() => kept(old, task)).toEqual(["turn_started"]);
    void (
      stopped === "interrupted"
        ? old.supervisor.sessions.interruptCrewmate(task, "interrupt", {
            actor: "captain",
            via: "tool",
            decision: null,
          })
        : old.supervisor.updates.pauseForUpdate(work.deviceId)
    ).catch(() => {});
    if (restart) {
      await expect.poll(() => endSent).toBe(true);
      await work.restartHome();
    }
    await expect
      .poll(() => kept(work.home(), task).slice(0, 2))
      .toEqual(["turn_started", "turn_ended: done"]);
    const settled = () =>
      work
        .home()
        .tasks.eventsOfKinds(task, ["note"])
        .flatMap(({ data }) => (data?.turnEnded ? [data] : []));
    await expect.poll(() => settled().length).toBeGreaterThan(0);
    const end = work
      .home()
      .tasks.eventsOfKinds(task, ["note"])
      .find(({ data }) => (data?.placedTurnBoundary as { type?: string })?.type === "turn_ended");
    expect(settled()[0]).toMatchObject({
      computer: work.deviceId,
      turnEnded: {
        outcome: stopped === "interrupted" ? "interrupted" : "paused",
        ends: [end?.ref],
      },
    });
  },
);

it("settles a clean turn as done after a stop that kept an earlier one from starting (the ask to tell verified work apart)", async () => {
  const work = await world();
  const task = "stopped-install";
  const home = work.home();
  const install = gate();
  stops.push(install.open);
  const asked = vi
    .spyOn(home.placed, "install")
    .mockImplementation(() => install.held.then(() => ({ outcome: "skipped" })));
  model([{ text: "Fixed the footer." }]);
  await work.start(task);
  await expect.poll(() => asked.mock.calls.length).toBe(1);
  await home.supervisor.sessions.interruptCrewmate(task, "interrupt", {
    actor: "captain",
    via: "tool",
    decision: null,
  });
  install.open();
  await expect.poll(() => home.tasks.get(task)?.activity).toBe("idle");
  expect(kept(home, task)).toEqual([]);
  await home.supervisor.steer.steerCrewmate(task, "Go on with the footer.");
  await expect.poll(() => home.tasks.get(task)?.outcome).toBe("Fixed the footer.");
  expect(
    home.tasks
      .eventsOfKinds(task, ["note"])
      .flatMap(({ data }) => (data?.turnEnded as { outcome?: string } | undefined)?.outcome ?? []),
  ).toEqual(["done"]);
});

it("keeps a continuation as done after a prompt that failed, the events between them lost here (the ask to tell verified work apart)", async () => {
  const claude = await scriptedClaudeWorld();
  stops.push(scriptedClaudeCleanup);
  const work = await world(undefined, { claude });
  const task = "failed-then-clean";
  const home = work.home();
  const answer = home.placed.answer.bind(home.placed);
  const lost: string[] = [];
  let through = 0;
  vi.spyOn(home.placed, "answer").mockImplementation((async (device, channel, request) => {
    if (channel !== "inf:work:events" || !("events" in request))
      return answer(device, channel, request);
    const from = request.events.findIndex(({ event }) => event.type === "turn_ended");
    if (lost.length === 0 && from < 0) return answer(device, channel, request);
    // The home says it holds these, and a power cut then takes the save.
    if (lost.length === 0)
      await answer(device, channel, { ...request, events: request.events.slice(0, from) });
    lost.push(...request.events.slice(Math.max(from, 0)).map(({ event }) => event.type));
    through = request.events.at(-1)?.seq ?? through;
    return { through, kept: through };
  }) as typeof home.placed.answer);
  try {
    claude.answer({ refuse: 403 });
    await work.start(task);
    await expect.poll(() => lost).toContain("turn_ended");
    claude.answer("hang");
    claude.continueTurn();
    await expect.poll(() => lost).toContain("continuation_started");
    const there = () => new PlacedTasks(work.dataDir).state(task);
    // Until that computer knows they are held, it sends them again.
    await expect.poll(() => there().kept).toBeGreaterThanOrEqual(through);
    // While the home is away: once back, it can prompt again before the check passes.
    await work.restartHome(async () => {
      claude.finishTurn("The background check passed.");
      await expect.poll(() => there().continuing).toBeUndefined();
    });
    await expect
      .poll(() => kept(work.home(), task).slice(0, 3))
      .toEqual(["turn_started", "turn_failed", "continuation_ended: done"]);
  } finally {
    claude.endClient();
  }
});

it.each([
  { when: "before its conversation is asked for", step: "indexUnderWay" },
  { when: "once its conversation is open", step: "allBegun" },
] as const)(
  "keeps a turn's end once when its task closes with the end's batch let in, $when (the ask to record every turn's end)",
  async ({ step }) => {
    const work = await world();
    const task = "closed-in-flight";
    const home = work.home();
    const held = gate();
    const paused = gate();
    stops.push(held.open, paused.open);
    let waiting = false;
    let batch: Parameters<typeof home.placed.answer<"inf:work:events">>[2] | undefined;
    const pause = async () => {
      if (!batch || waiting) return;
      waiting = true;
      await paused.held;
    };
    const answer = home.placed.answer.bind(home.placed);
    vi.spyOn(home.placed, "answer").mockImplementation((async (device, channel, request) => {
      if (channel === "inf:work:events" && "events" in request)
        if (request.events.some(({ event }) => event.type === "turn_ended")) batch ??= request;
      return answer(device, channel, request);
    }) as typeof home.placed.answer);
    const read = PlacedLedger.prototype[step];
    vi.spyOn(PlacedLedger.prototype, step).mockImplementation(async function (this: PlacedLedger) {
      await pause();
      return read.call(this);
    });
    model([{ text: "Fixed the footer link.", held: held.held }]);
    await work.start(task);
    await expect.poll(() => kept(home, task)).toEqual(["turn_started"]);
    held.open();
    await expect.poll(() => waiting).toBe(true);
    await home.supervisor.settling.closing.closeTask(task, {
      status: "done",
      reason: "answered",
      actor: "firstmate",
      text: "",
    });
    paused.open();
    await expect.poll(() => kept(home, task)).toEqual(["turn_started", "turn_ended: done"]);
    expect(home.tasks.get(task)?.status).toBe("done");
    const settled = home.tasks
      .eventsOfKinds(task, ["note"])
      .flatMap(({ data }) => (data?.turnEnded as { outcome?: string } | undefined)?.outcome ?? []);
    expect(settled).toEqual(["interrupted"]);
    if (!batch) throw new Error("The worker sent no end.");
    // One that first knocks after the close is still refused.
    await expect(answer(work.deviceId, "inf:work:events", batch)).rejects.toThrow("is closed on");
    expect(kept(home, task)).toEqual(["turn_started", "turn_ended: done"]);
  },
);

// The ask to record every turn's end: a computer that closed the conversation too lets go of its
// events at a refusal, so one given before the end is on the disk loses it for good.
it.each([
  { fails: "the disk refuses the save", again: "the home restarts" },
  { fails: "the row cannot be written", again: "the computer restarts" },
  { fails: "the row cannot be written", again: "the home restarts" },
  { fails: "the task is open and the home refuses it", again: "the home restarts" },
  { fails: "nothing is saved yet", again: "the home restarts" },
] as const)(
  "leaves a closed task's end with its computer until it is on the disk, when $fails and $again",
  async ({ fails, again }) => {
    let armed = false;
    let syncs = 0;
    let disk = gate();
    const work = await world(undefined, {
      beforeSync: async () => {
        if (!armed) return;
        syncs += 1;
        await disk.held;
        if (syncs === 1 && fails === "the disk refuses the save")
          throw new Error("The disk refused the save.");
      },
    });
    const task = "closed-before-saved";
    const home = work.home();
    const held = gate();
    const paused = gate();
    stops.push(held.open, paused.open, () => disk.open());
    const open = fails === "the task is open and the home refuses it";
    const quits = fails === "nothing is saved yet";
    let end: PlacedEventRecord | undefined;
    let waiting = false;
    let answers = 0;
    const answer = home.placed.answer.bind(home.placed);
    vi.spyOn(home.placed, "answer").mockImplementation((async (device, channel, request) => {
      if (channel !== "inf:work:events" || !("events" in request))
        return answer(device, channel, request);
      end ??= request.events.find(({ event }) => event.type === "turn_ended");
      return answer(device, channel, request).finally(() => {
        if (end) answers += 1;
      });
    }) as typeof home.placed.answer);
    const read = PlacedLedger.prototype.indexUnderWay;
    vi.spyOn(PlacedLedger.prototype, "indexUnderWay").mockImplementation(async function (
      this: PlacedLedger,
    ) {
      if (end && !waiting) {
        waiting = true;
        if (open) throw new Error("The home could not read its calls.");
        await paused.held;
      }
      return read.call(this);
    });
    // Read from its files, as its next run would.
    const there = () => new PlacedTasks(work.dataDir);
    const endThere = () =>
      there()
        .outbox(task, there().state(task).kept)
        .some(({ event }) => event.type === "turn_ended");
    model([{ text: "Fixed the footer link.", held: held.held }]);
    await work.start(task);
    await expect.poll(() => kept(home, task)).toEqual(["turn_started"]);
    held.open();
    await expect.poll(() => waiting).toBe(true);
    if (open) await expect.poll(() => answers).toBeGreaterThan(0);
    armed = open;
    disk = gate();
    await home.supervisor.settling.closing.closeTask(task, {
      status: "done",
      reason: "answered",
      actor: "firstmate",
      text: "",
    });
    await expect.poll(() => there().state(task).closed).toBe(true);
    armed = true;
    if (fails === "the row cannot be written")
      vi.spyOn(home.tasks.turns, "keepPlacedBoundary").mockImplementationOnce(() => {
        throw new Error("The record could not be written.");
      });
    if (!quits) paused.open();
    if (fails === "the disk refuses the save") {
      await expect.poll(() => syncs).toBe(1);
      expect(endThere()).toBe(true);
      disk.open();
    }
    if (!quits) await expect.poll(() => answers).toBeGreaterThan(0);
    expect(endThere()).toBe(true);
    if (!open) disk = gate();
    const before = syncs;
    if (again === "the home restarts") await work.restartHome();
    else await work.restartComputer();
    // Sent again, and still there while its save waits.
    await expect.poll(() => syncs).toBeGreaterThan(before);
    expect(endThere()).toBe(true);
    disk.open();
    await expect.poll(endThere).toBe(false);
    if (!end) throw new Error("The worker sent no end.");
    const rows = measurements(work.home(), task);
    expect(kept(work.home(), task)).toEqual(["turn_started", "turn_ended: done"]);
    expect(rows[1]).toMatchObject({ at: end.at, boundary: { sequence: end.seq } });
    // What is first sent after the close still writes nothing.
    const { stay } = work.home().tasks.placement.stayOf(task);
    const events = [{ ...end, seq: end.seq + 1 }];
    await expect(
      work.home().placed.answer(work.deviceId, "inf:work:events", { task, stay, events }),
    ).rejects.toThrow("is closed on");
    expect(measurements(work.home(), task)).toEqual(rows);
  },
);

/**
 * A turn whose task closes, unless `open`, while the home holds its end's batch, so a quit then
 * leaves that ask cut: every event `sent`, by number. That computer still holds them all, or with
 * `gone` all but the first request's; either way some come between those and the held batch.
 */
async function endHeldAtClose(
  work: Awaited<ReturnType<typeof world>>,
  task: string,
  { gone = false, open = false } = {},
) {
  const home = work.home();
  const [paused, written] = [gate(), gate()];
  stops.push(paused.open, written.open);
  const sent = new Map<number, PlacedEventRecord>();
  const ends = () => [...sent.values()].some(({ event }) => event.type === "turn_ended");
  const answer = home.placed.answer.bind(home.placed);
  vi.spyOn(home.placed, "answer").mockImplementation((async (device, channel, request) => {
    if (channel === "inf:work:events" && "events" in request)
      for (const record of request.events) sent.set(record.seq, record);
    return answer(device, channel, request);
  }) as typeof home.placed.answer);
  const saves = vi.spyOn(PlacedLedger.prototype, "keepPlace");
  const full = () => saves.mockRejectedValue(new Error("ENOSPC: no space left on device, write"));
  if (!gone) full();
  let waiting = false;
  const read = PlacedLedger.prototype.indexUnderWay;
  const reads = vi
    .spyOn(PlacedLedger.prototype, "indexUnderWay")
    .mockImplementation(async function (this: PlacedLedger) {
      if (ends() && !waiting) {
        waiting = true;
        await paused.held;
      }
      return read.call(this);
    });
  model([
    { tools: [{ name: "bash", args: { command: "echo ok" } }] },
    { text: "Fixed the footer link.", held: written.held },
  ]);
  await work.start(task);
  const letGo = () => new PlacedTasks(work.dataDir).state(task).kept;
  await expect.poll(() => letGo() > 0 || !gone).toBe(true);
  full();
  await expect.poll(() => Math.max(...sent.keys()) > letGo() + 1).toBe(true);
  written.open();
  await expect.poll(() => waiting).toBe(true);
  if (!open) {
    await closeBoth(home, work.dataDir, task);
  }
  saves.mockRestore();
  reads.mockRestore();
  return sent;
}

/** Closed there too: refused before that, the computer keeps its events until its next welcome. */
async function closeBoth(home: PlacedHome, dataDir: string, task: string): Promise<void> {
  await home.supervisor.settling.closing.closeTask(task, {
    status: "done",
    reason: "answered",
    actor: "firstmate",
    text: "",
  });
  await expect.poll(() => new PlacedTasks(dataDir).state(task).closed).toBe(true);
}

/** What a power cut takes of a turn's boundaries: the rows not on the disk yet. */
function loseRows(home: PlacedHome): void {
  home.db.prepare("DELETE FROM task_events WHERE ref LIKE 'placed-turn-boundary:%'").run();
}

function passed(home: PlacedHome, task: string): unknown[] {
  return home.tasks
    .eventsOfKinds(task, ["note"])
    .flatMap(({ ref, data }) => (ref?.startsWith("crew-turn:passed:") ? [data?.through] : []));
}

// The ask to record every turn's end: that computer sends the ask a restart cut alone, before the
// events ahead of it, so what a batch leaves out says nothing of what it still has.
it.each([
  { cut: "comes to a home with no place", gone: false },
  { cut: "comes twice, its answer lost", gone: false },
  { cut: "holds only what came after the close", gone: false },
  { cut: "follows events that computer let go of", gone: true },
  { cut: "comes to a home with no place, the task still open", gone: false, open: true },
  { cut: "comes as the roster cannot be read", gone: false, roster: "refused" },
  {
    cut: "comes as the roster cannot be read, the task open",
    gone: false,
    open: true,
    roster: "refused",
  },
  { cut: "comes as the link drops, the task open", gone: false, open: true, roster: "cut" },
  {
    cut: "comes as the task closes and the roster fails",
    gone: false,
    open: true,
    roster: "closing",
  },
] as { cut: string; gone: boolean; open?: true; roster?: "refused" | "cut" | "closing" }[])(
  "asks a task's computer for the events before a batch that $cut, and passes over only those it let go of",
  async ({ cut, gone, open = false, roster }) => {
    const work = await world();
    const task = "cut-at-close";
    const sent = await endHeldAtClose(work, task, { gone, open });
    const last = Math.max(...sent.keys());
    const there = () => new PlacedTasks(work.dataDir);
    const held = () => there().outbox(task, there().state(task).kept);
    const letGo = there().state(task).kept;
    expect(letGo > 0).toBe(gone);
    let batches = 0;
    let cutFrom = 0;
    let atRefusal: unknown;
    let failed = 0;
    let answering = false;
    await work.restartHome(
      () => {
        if (gone) rmSync(join(crewmatePlacedDir(work.home().paths, task), "state.json"));
      },
      (fresh) => {
        if (!gone) loseRows(fresh);
        const ask = fresh.devices.ask.bind(fresh.devices);
        vi.spyOn(fresh.devices, "ask").mockImplementation((async (device, channel, ...rest) => {
          // Only what this first batch asks; the roster read at the contact came before it.
          if (!roster || channel !== "inf:session:roster" || !answering)
            return ask(device, channel, ...rest);
          failed += 1;
          if (roster === "cut") {
            await fresh.drop();
            void fresh.listen();
          }
          if (roster === "closing") await closeBoth(fresh, work.dataDir, task);
          throw new Error("The roster could not be read.");
        }) as typeof fresh.devices.ask);
        const answer = fresh.placed.answer.bind(fresh.placed);
        vi.spyOn(fresh.placed, "answer").mockImplementation((async (device, channel, request) => {
          if (channel !== "inf:work:events" || !("events" in request))
            return answer(device, channel, request);
          batches += 1;
          const only = batches === 1;
          const [first] = request.events;
          if (only) cutFrom = first?.seq ?? 0;
          const events =
            only && cut === "holds only what came after the close" && first
              ? [{ ...first, seq: last + 1 }]
              : request.events;
          if (only && roster)
            await expect.poll(() => fresh.placed.ready(work.deviceId, "none")).toBe(true);
          answering = only;
          const answered = await answer(device, channel, { ...request, events })
            .catch((refusal: unknown) => {
              atRefusal ??= measurements(fresh, task);
              throw refusal;
            })
            .finally(() => {
              answering = false;
            });
          if (only && cut === "comes twice, its answer lost") {
            await fresh.drop();
            await fresh.listen();
          }
          return answered;
        }) as typeof fresh.placed.answer);
      },
    );
    await expect.poll(held).toEqual([]);
    expect(cutFrom).toBeGreaterThan(letGo + 1);
    const boundaries = [...sent.values()].filter(({ event }) =>
      ["turn_started", "turn_ended"].includes(event.type),
    );
    const rows = measurements(work.home(), task);
    expect(
      rows.map(({ at, boundary }) => [at, (boundary as { sequence: number }).sequence]),
    ).toEqual(boundaries.map(({ at, seq }) => [at, seq]));
    // Every row was in the record before that computer was told to let its copy go.
    expect(atRefusal).toEqual(open && roster !== "closing" ? undefined : rows);
    expect(failed > 0).toBe(roster !== undefined);
    expect(passed(work.home(), task)).toEqual(gone ? [letGo] : []);
  },
);

// The ask to record every turn's end: a refusal lets events go only when that computer had closed the
// task before it sent them. One that crosses the close sends them again on the same connection; a
// batch only heard waits for the next welcome.
it.each([
  { fails: "the events before the batch did not come when asked for" },
  { fails: "the batch could not be taken" },
  { fails: "the task's record could not be read" },
] as const)(
  "leaves an open task's end with its computer when $fails and both close before the answer lands",
  async ({ fails }) => {
    const work = await world();
    const task = "closed-before-answer";
    const sent = await endHeldAtClose(work, task, { open: true });
    const there = () => new PlacedTasks(work.dataDir);
    const held = () => there().outbox(task, there().state(task).kept);
    const before = held();
    const asked = fails === "the events before the batch did not come when asked for";
    let batches = 0;
    let landed = false;
    let again = 0;
    let reconnects = 0;
    await work.restartHome(undefined, (fresh) => {
      loseRows(fresh);
      stops.push(
        fresh.devices.onWorkDevice(() => {
          if (landed) reconnects += 1;
        }),
      );
      const ask = fresh.devices.ask.bind(fresh.devices);
      vi.spyOn(fresh.devices, "ask").mockImplementation((async (device, channel, ...rest) => {
        if (asked && channel === "inf:session:roster" && batches > 0 && !landed)
          throw new Error("The roster could not be read.");
        return ask(device, channel, ...rest);
      }) as typeof fresh.devices.ask);
      const read = PlacedLedger.prototype.indexUnderWay;
      vi.spyOn(PlacedLedger.prototype, "indexUnderWay").mockImplementation(async function (
        this: PlacedLedger,
      ) {
        if (fails === "the batch could not be taken" && batches === 1 && !landed)
          throw new Error("The home could not read its calls.");
        return read.call(this);
      });
      const answer = fresh.placed.answer.bind(fresh.placed);
      let cut: PlacedEventRecord[] = [];
      vi.spyOn(fresh.placed, "answer").mockImplementation((async (device, channel, request) => {
        if (channel !== "inf:work:events" || !("events" in request))
          return answer(device, channel, request);
        if (landed) {
          again += 1;
          return answer(device, channel, request);
        }
        if (batches === 0) {
          await expect.poll(() => fresh.placed.ready(work.deviceId, "none")).toBe(true);
          cut = request.events;
        }
        batches += 1;
        if (fails === "the task's record could not be read")
          vi.spyOn(fresh.tasks, "get").mockImplementationOnce(() => {
            throw new Error("The record could not be read.");
          });
        const answered = answer(device, channel, { ...request, events: cut });
        if (batches < (asked ? 2 : 1)) return answered;
        await answered.catch(() => undefined);
        await closeBoth(fresh, work.dataDir, task);
        landed = true;
        return answered;
      }) as typeof fresh.placed.answer);
    });
    await expect.poll(() => landed).toBe(true);
    const boundaries = [...sent.values()]
      .filter(({ event }) => ["turn_started", "turn_ended"].includes(event.type))
      .map(({ at, seq }) => [at, seq]);
    const rows = () =>
      measurements(work.home(), task).map(({ at, boundary }) => [
        at,
        (boundary as { sequence: number }).sequence,
      ]);
    expect(before.map(({ seq }) => seq)).toEqual([...sent.keys()]);
    if (asked) expect(held()).toEqual(before);
    else {
      await expect.poll(held).toEqual([]);
      expect(again).toBeGreaterThan(0);
      expect(rows()).toEqual(boundaries);
      expect(reconnects).toBe(0);
    }
    await work.restartHome();
    await expect.poll(held).toEqual([]);
    expect(rows()).toEqual(boundaries);
    expect(passed(work.home(), task)).toEqual([]);
  },
);

it("keeps an end let in before its task closed, and not one first sent beside it after (the approved close rule)", async () => {
  const work = await world();
  const task = "mixed-after-close";
  const sent = await endHeldAtClose(work, task);
  const records = [...sent.values()];
  const end = records.at(-1);
  if (end?.event.type !== "turn_ended") throw new Error("The worker sent no end.");
  await work.restartHome(undefined, async (fresh) => {
    loseRows(fresh);
    const { stay } = fresh.tasks.placement.stayOf(task);
    const events = [...records, { ...end, seq: end.seq + 1 }];
    const refusal = await fresh.placed
      .answer(work.deviceId, "inf:work:events", { task, stay, events })
      .then(
        () => "answered",
        (caught: Error) => caught.message,
      );
    expect(
      measurements(fresh, task).map(({ boundary }) => (boundary as { sequence: number }).sequence),
    ).toEqual([1, end.seq]);
    expect(refusal).toContain("is closed on");
  });
});

it("settles a prompt its computer cut as cut after a continuation that failed, the home attached throughout (the ask to tell verified work apart)", async () => {
  const claude = await scriptedClaudeWorld();
  stops.push(scriptedClaudeCleanup);
  const work = await world(undefined, { claude });
  const task = "failed-then-cut";
  const home = work.home();
  const settled = () =>
    home.tasks
      .eventsOfKinds(task, ["note"])
      .flatMap(({ data }) => (data?.turnEnded as { outcome?: string } | undefined)?.outcome ?? []);
  try {
    claude.answer({ text: "The background check started." });
    await work.start(task);
    await expect.poll(settled).toEqual(["done"]);
    claude.answer({ refuse: 403 });
    claude.continueTurn();
    await expect.poll(settled).toEqual(["done", "failed"]);
    const before = kept(home, task).length;
    claude.answer("hang");
    void home.supervisor.steer.steerCrewmate(task, "Read the check again.").catch(() => {});
    await expect.poll(() => kept(home, task).slice(before)).toEqual(["turn_started"]);
    claude.answer({ text: "Read it again." });
    await work.restartComputer();
    await expect
      .poll(() => kept(home, task).slice(before, before + 2))
      .toEqual(["turn_started", "turn_ended: interrupted"]);
    await expect.poll(() => settled().slice(0, 3)).toEqual(["done", "failed", "cut"]);
  } finally {
    claude.endClient();
  }
});
