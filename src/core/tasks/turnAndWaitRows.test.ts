import type { PlacedState } from "@shared/work";
import { describe, expect, it, vi } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "./seedTask";
import { TaskService } from "./taskService";

// The captain's ask: record every task state change with its computer and its time.
// Each expected list is every row kept, in the order written.

const T0 = Date.parse("2026-11-02T17:00:00.000Z");
const at = (minutes: number) => T0 + minutes * 60_000;
const HOME = "Harbour Mac";
const MINI = "studio-mac-mini";
const HEAD = "4f1c9a7e2b0d3c5a6e8f9b1d2c3e4f5a6b7c8d9e";

type Kept = Record<string, unknown> & {
  taskWait?: { kind: string; state: string };
  turnEnded?: { from: number; outcome: string; ends: string[] };
  placedTurnBoundary?: { computer: string; type: string };
};

/** Every row kept of the task's turns and waits: what, at which minute, on which computer. */
function rowsOf(tasks: TaskService, id = "buoy") {
  return tasks.eventsOfKinds(id, ["note"]).flatMap(({ at: when, ref, data }) => {
    const { taskWait, turnEnded, placedTurnBoundary, computer, homeComputer } = (data ??
      {}) as Kept;
    const what = placedTurnBoundary
      ? placedTurnBoundary.type
      : taskWait
        ? `${taskWait.kind} ${taskWait.state}`
        : ref?.startsWith("crew-turn:")
          ? `${ref.split(":")[1]}${turnEnded ? ` ${turnEnded.outcome}` : ""}`
          : undefined;
    if (!what) return [];
    return [[what, (when - T0) / 60_000, placedTurnBoundary?.computer ?? computer ?? homeComputer]];
  });
}

function started(deviceId?: string) {
  const db = openInMemoryDatabase();
  let clock = T0;
  const serve = () =>
    new TaskService({ db, strict: true, now: () => clock, homeComputer: () => HOME });
  const tasks = serve();
  for (const [id, title] of [
    ["buoy", "Place the buoy"],
    ["mooring", "Lay the mooring"],
  ] as const)
    seedTask(tasks, {
      id,
      title,
      intent: { goal: title, userWords: title },
      worktreeDir: `/work/${id}`,
      status: "idle",
      ...(deviceId ? { deviceId } : {}),
    });
  return { db, tasks, restart: serve, setClock: (minutes: number) => (clock = at(minutes)) };
}

type Tasks = ReturnType<typeof started>["tasks"];

describe("keeps when each recorded wait of a started task began and ended, and on which computer", () => {
  const report =
    (declared: Parameters<Tasks["turns"]["recordReport"]>[1]["declared"]) => (tasks: Tasks) =>
      void tasks.turns.recordReport("buoy", { text: "The buoy is placed.", declared });
  const close = (status: "done" | "dropped") => (tasks: Tasks) =>
    void tasks.close("mooring", {
      status,
      reason: status === "done" ? "answered" : "cancelled",
      actor: "firstmate",
      text: "The mooring is settled.",
    });
  const link = (tasks: Tasks) => void tasks.graph.link("mooring", "buoy", "blocks", "firstmate");
  const hold = (minutes: number) => (tasks: Tasks) =>
    void tasks.turns.hold("buoy", { until: at(minutes), reason: "The tide turns at noon." });
  const clear = (tasks: Tasks) => void tasks.turns.clearDeclaration("buoy");
  const watched = (tasks: Tasks) =>
    tasks.delivery.recordChangeEvidence("buoy", {
      headSha: HEAD,
      ciWatch: { head: HEAD, since: at(10), nextAt: at(12), tries: 0 },
    });
  const cleared = (tasks: Tasks) =>
    tasks.delivery.recordChangeEvidence("buoy", { ciWatch: undefined });
  const run = { runId: 812, name: "Harbour build", attempt: 1, since: at(10), nextAt: at(12) };

  const waits: {
    wait: string;
    kind: string;
    begin: (tasks: Tasks) => void;
    end: (tasks: Tasks) => void;
  }[] = [
    {
      wait: "the backlog",
      kind: "backlog",
      begin: (tasks) => void tasks.starts.setQueued("buoy", "unqueue-task", { actor: "firstmate" }),
      end: (tasks) => void tasks.starts.leaveBacklog("buoy", { actor: "firstmate" }),
    },
    { wait: "a hold a new turn ended", kind: "hold", begin: hold(60), end: clear },
    {
      wait: "a hold whose time came",
      kind: "hold",
      begin: hold(30),
      end: (tasks) => void tasks.placement.setGate("buoy", null),
    },
    {
      wait: "a check-back",
      kind: "check-back",
      begin: report({ checkBack: { minutes: 20, waitingFor: "the tide" } }),
      end: clear,
    },
    { wait: "a task that closed done", kind: "dependency", begin: link, end: close("done") },
    { wait: "a task that was dropped", kind: "dependency", begin: link, end: close("dropped") },
    {
      wait: "a named workflow run",
      kind: "run",
      begin: (tasks) => tasks.delivery.recordChangeEvidence("buoy", { runWatches: [run] }),
      end: (tasks) => tasks.delivery.recordChangeEvidence("buoy", { runWatches: undefined }),
    },
    { wait: "watched checks", kind: "checks", begin: watched, end: cleared },
    {
      wait: "the captain",
      kind: "captain",
      begin: report({ wait: { reason: "Which datum should the chart use?" } }),
      end: clear,
    },
  ];

  it.each(
    waits.flatMap((each) => [
      { ...each, computer: HOME, deviceId: undefined },
      { ...each, computer: MINI, deviceId: MINI },
    ]),
  )("$wait, on $computer", ({ kind, begin, end, computer, deviceId }) => {
    const { tasks, setClock } = started(deviceId);
    setClock(10);
    begin(tasks);
    // Neither the same write again nor an unrelated one starts another wait.
    setClock(20);
    tasks.noteProgress("buoy", "Read the chart.");
    expect(rowsOf(tasks)).toEqual([[`${kind} began`, 10, computer]]);
    setClock(30);
    end(tasks);
    setClock(40);
    tasks.noteProgress("buoy", "Read the chart again.");
    expect(rowsOf(tasks)).toEqual([
      [`${kind} began`, 10, computer],
      [`${kind} ended`, 30, computer],
    ]);
    expect(tasks.timeline("buoy").filter(({ data }) => data?.taskWait)).toEqual([]);
  });

  it("ends a wait after the app restarted, with the close that ended it", () => {
    const { tasks, restart, setClock } = started();
    setClock(10);
    hold(60)(tasks);
    setClock(35);
    const again = restart();
    again.noteProgress("buoy", "Read the chart.");
    again.close("buoy", { status: "done", reason: "answered", actor: "crewmate", text: "done" });
    expect(rowsOf(again)).toEqual([
      ["hold began", 10, HOME],
      ["hold ended", 35, HOME],
    ]);
  });

  it("starts a wait from before these rows at the time its record gives", () => {
    const { db, tasks, restart, setClock } = started();
    setClock(10);
    tasks.starts.setQueued("buoy", "unqueue-task", { actor: "firstmate" });
    setClock(15);
    link(tasks);
    tasks.turns.hold("mooring", { until: at(60), reason: "The tide turns at noon." });
    db.prepare("DELETE FROM task_events WHERE ref GLOB 'task-wait:*'").run();
    setClock(35);
    const updated = restart();
    updated.noteProgress("buoy", "Read the chart.");
    expect(rowsOf(updated).sort()).toEqual([
      ["backlog began", 10, HOME],
      ["dependency began", 15, HOME],
    ]);
    expect(rowsOf(updated, "mooring")).toEqual([["hold began", 15, HOME]]);
  });

  const finish = (tasks: Tasks) =>
    void tasks.close("buoy", { status: "done", reason: "answered", actor: "host", text: "" });
  const unlink = (tasks: Tasks) => void tasks.graph.unlink("mooring", "buoy", "blocks", "host");
  // The wait stood before the update, so the first write after it is the last that can say so.
  it.each([
    { first: "clears the watch", kind: "checks", begin: watched, write: cleared },
    { first: "closes the task", kind: "checks", begin: watched, write: finish },
    { first: "closes its blocker", kind: "dependency", begin: link, write: close("done") },
    { first: "ends its hold", kind: "hold", begin: hold(60), write: clear },
    { first: "removes its link", kind: "dependency", begin: link, write: unlink },
  ])(
    "keeps both ends of a wait from before these rows when the first write after an update $first",
    (each) => {
      const { db, tasks, restart, setClock } = started();
      // One that ended before the update left nothing in the record to date it by.
      setClock(5);
      hold(90)(tasks);
      clear(tasks);
      setClock(10);
      each.begin(tasks);
      db.prepare("DELETE FROM task_events WHERE ref GLOB 'task-wait:*'").run();
      const updated = restart();
      setClock(35);
      each.write(updated);
      expect(rowsOf(updated)).toEqual([
        [`${each.kind} began`, 10, HOME],
        [`${each.kind} ended`, 35, HOME],
      ]);
    },
  );

  // The delivery record names this wait, and no link does.
  const fix = (tasks: Tasks) =>
    tasks.delivery.recordChangeEvidence("buoy", {
      headSha: HEAD,
      ci: "red",
      ciRepair: {
        failures: [{ headSha: HEAD, checks: ["unit"] }],
        diagnoses: [
          {
            headSha: HEAD,
            check: "unit",
            classification: "baseline-blocked",
            evidence: "The same test fails on main.",
            dependencyTask: "mooring",
            at: at(10),
          },
        ],
        repairs: [],
      },
    });
  // The ask: every change of state is recorded when it happens, a wait that begins again included.
  it.each([
    { on: "a failing check another task fixes", begin: fix, began: 10, status: "done" },
    { on: "a failing check another task fixes", begin: fix, began: 10, status: "dropped" },
    { on: "a linked task", begin: link, began: 12, status: "done" },
    { on: "a linked task", begin: link, began: 12, status: "dropped" },
  ] as const)(
    "ends a wait on $on as that task closes $status, and begins it again as it reopens",
    ({ begin, began, status }) => {
      const { tasks, setClock } = started();
      setClock(12);
      begin(tasks);
      setClock(30);
      tasks.close("mooring", {
        status,
        reason: status === "done" ? "finished" : "cancelled",
        actor: "host",
        data: { container: true },
      });
      setClock(60);
      // Work filed under a closed task opens it again.
      seedTask(tasks, {
        id: "shackle",
        title: "Fit the shackle",
        parentId: "mooring",
        status: "queued",
      });
      expect(rowsOf(tasks)).toEqual([
        ["dependency began", began, HOME],
        ["dependency ended", 30, HOME],
        ["dependency began", 60, HOME],
      ]);
    },
  );

  it("keeps nothing for a write that failed, and the wait once it is written", () => {
    const { tasks, setClock } = started();
    setClock(10);
    expect(() =>
      tasks.together(() => {
        hold(60)(tasks);
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    expect(rowsOf(tasks)).toEqual([]);
    hold(60)(tasks);
    expect(rowsOf(tasks)).toEqual([["hold began", 10, HOME]]);
  });
});

describe("keeps when each turn began and how it ended, and on which computer", () => {
  /** A crewmate at work on its first turn on the first mate's own computer, over the case's clock. */
  async function atWork(now: () => number) {
    const crewmate = fakeCrewmate();
    const home = setup(crewmate, { now, homeComputer: () => HOME });
    const { taskId } = await home.supervisor.intake.commission({
      title: "Place the buoy",
      intent: { goal: "Place the buoy.", userWords: "Place the buoy." },
    });
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    return { crewmate, home, taskId };
  }

  it("names the first mate's own computer on a turn run there, and keeps the start of one the app quit during", async () => {
    let clock = at(0);
    const { crewmate, home, taskId } = await atWork(() => clock);
    clock = at(10);
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await vi.waitFor(() => expect(home.tasks.get(taskId)?.activity).toBe("idle"));
    clock = at(20);
    await home.supervisor.steer.steerCrewmate(taskId, "Now the mooring.", "captain");
    await vi.waitFor(() => expect(home.tasks.get(taskId)?.activity).toBe("running"));
    // The app quits here: a fresh process has only what the record kept.
    const after = new TaskService({ db: home.db, strict: true });
    expect(rowsOf(after, taskId)).toEqual([
      ["kept", 0, HOME],
      ["started", 0, HOME],
      ["ended done", 10, HOME],
      ["started", 20, HOME],
    ]);
    const [settled] = after
      .eventsOfKinds(taskId, ["note"])
      .flatMap(({ data }) => (data as Kept | null)?.turnEnded ?? []);
    expect(settled).toEqual({ from: at(0), outcome: "done", ends: [] });
  });

  // The captain's ask: each turn's end. Nobody hears one a cancel or a close did not wait for.
  it.each(
    ["cancel", "settle"]
      .flatMap((stop) =>
        ["prompt", "continuation"].flatMap((run) =>
          [false, true].map((first) => [stop, run, first]),
        ),
      )
      .concat([["failure", "prompt", true]]),
  )(
    "keeps one end of a turn as it meets a %s in its %s, its own end first: %s",
    async (stop, run, first) => {
      const own = run === "continuation";
      let clock = at(0);
      const { crewmate, home, taskId } = await atWork(() => clock);
      if (own) {
        crewmate.finishPrompt();
        await vi.waitFor(() => expect(home.tasks.get(taskId)?.activity).toBe("idle"));
        crewmate.emit({ type: "continuation_started" });
      }
      const before = rowsOf(home.tasks, taskId);
      const end = () => {
        if (own) crewmate.emit({ type: "continuation_ended" });
        else crewmate.failPrompt("The client exited.");
      };
      crewmate.abort = async () => void (first && end());
      clock = at(30);
      const close = { status: "done", reason: "answered", actor: "firstmate", text: "" } as const;
      if (stop === "cancel") await home.supervisor.sessions.interruptCrewmate(taskId, "cancel");
      else if (stop === "settle") await home.supervisor.settling.closing.closeTask(taskId, close);
      else end();
      await vi.waitFor(() => expect(home.tasks.get(taskId)?.closedAt).toBe(at(30)));
      clock = at(40);
      if (!first) end();
      await new Promise((resolve) => setImmediate(resolve));
      const outcome = stop === "failure" ? "failed" : "interrupted";
      expect(rowsOf(home.tasks, taskId)).toEqual([...before, [`ended ${outcome}`, 30, HOME]]);
    },
  );

  const hear = (tasks: Tasks, sequence: number, event: Heard) => {
    const source = { computer: MINI, stay: 1, sequence, at: at(sequence) };
    return tasks.turns.keepPlacedBoundary("buoy", source, event) ?? "";
  };
  type Heard = Parameters<Tasks["turns"]["keepPlacedBoundary"]>[2];

  // A stop lives in the app's memory, and the other computer still says done after it. Only the
  // stop that met the turn makes it anything else, a restart of the app before its end included.
  it.each([
    ["done", "nothing", ["start"]],
    ["paused", "a pause", ["start", "held"]],
    ["done", "a pause let go", ["start", "held", "let-go"]],
    ["interrupted", "a stop", ["start", "requested"]],
    ["done", "a stop that failed", ["start", "requested", "abort-failed"]],
    ["done", "a pause of a turn that ended", ["start", "held", "ended there", "start"]],
    ["done", "a stop of a turn at home", ["home", "start", "requested", "there", "start"]],
  ] as const)("settles a turn elsewhere as %s after %s", (outcome, _after, rows) => {
    const { tasks, restart } = started(MINI);
    const done = { type: "turn_ended", outcome: "done" } as const;
    const ended = (turn: number): Heard => ({ ...done, turn, undelivered: [] });
    for (const [minute, row] of rows.entries())
      if (row === "start") tasks.turns.keepTurnStart("buoy", at(minute));
      else if (row === "held" || row === "let-go") tasks.turns.noteTurnHold("buoy", row);
      else if (row === "ended there") hear(tasks, 1, ended(1));
      else if (row === "home" || row === "there")
        tasks.placement.setDevice("buoy", row === "home" ? null : MINI);
      else {
        const by = { actor: "captain", mode: "interrupt", via: "tool", decision: null } as const;
        tasks.turns.recordInterrupt("buoy", { ...by, effect: row });
      }
    const again = restart();
    // The home writes a start again for the turn it finds running as it comes back.
    again.turns.keepTurnStart("buoy", at(20));
    const ends = [hear(again, 2, ended(2))];
    again.turns.keepTurnEnd("buoy", { from: at(20), outcome: "done", ends });
    // The turn after it met no stop.
    again.turns.keepTurnEnd("buoy", { from: at(25), outcome: "done", ends: [] });
    const settled = rowsOf(again).filter(([what]) => String(what).startsWith("ended "));
    expect(settled).toEqual([`ended ${outcome}`, "ended done"].map((what) => [what, 0, MINI]));
  });

  // A continuation's clean end, and what the home kept of the same stay before it.
  it.each([
    ["failed", "its own failure", ["starts 1", "fails 2"]],
    ["failed", "its own, past events an older place lost", ["starts 4", "fails 5", "passed 3"]],
    ["done", "a prompt's failure, its start lost", ["prompt 1", "fails 2"]],
    ["done", "an earlier one's, the rest lost", ["starts 1", "fails 2", "passed 8"]],
    ["done", "one in another conversation's count", ["starts 1", "fails 2", "passed"]],
    ["done", "a failure numbered after it", ["starts 1", "fails 12"]],
  ])("keeps a lone clean end as %s after %s", (outcome, _after, rows) => {
    const { tasks } = started(MINI);
    const events: Record<string, Heard> = {
      starts: { type: "continuation_started" },
      prompt: { type: "turn_started", turn: 1, orderId: "order-1" },
      fails: { type: "turn_failed", taskId: "buoy", error: "The model is overloaded." },
    };
    for (const row of rows) {
      const [what = "", number] = row.split(" ");
      const event = events[what];
      if (event) hear(tasks, Number(number), event);
      else tasks.turns.notePassedEvents("buoy", MINI, number ? Number(number) : undefined);
    }
    const ref = hear(tasks, 9, { type: "continuation_ended" });
    const row = tasks.eventsOfKinds("buoy", ["note"]).find((each) => each.ref === ref);
    expect(row?.data?.placedTurnBoundary).toMatchObject({ outcome });
  });

  const RAN = "b7a4e1d9-2c43-4d0f-8a6e-51c1f0a9d3e8";
  const OPEN = "6f1c0c52-8f0e-4f0b-9a35-0d6f6f3f2f10";
  const state = { resume: OPEN, seq: 4, running: undefined } as unknown as PlacedState;
  // Only the computer that ran a turn knows its conversation, so the home never fills one in.
  it.each([
    { says: "names it", event: { conversation: RAN }, kept: { conversation: RAN } },
    {
      says: "names it beside another now open",
      event: { conversation: RAN, state },
      kept: { conversation: RAN },
    },
    { says: "is older and sends its state", event: { state }, kept: { conversation: OPEN } },
    // What it opened again is an earlier turn's, which this one never reached.
    {
      says: "says none ran beside another now open",
      event: { conversation: null, state },
      kept: {},
    },
    { says: "names none", event: {}, kept: {} },
  ])(
    "keeps the conversation a turn ran in as a computer that $says tells it",
    ({ event, kept }) => {
      const { tasks, setClock } = started(MINI);
      setClock(9);
      const source = { computer: MINI, stay: 1, sequence: 4, at: at(7) };
      const undelivered: string[] = [];
      const ended = { type: "turn_ended", turn: 2, outcome: "done", undelivered } as const;
      const ref = tasks.turns.keepPlacedBoundary("buoy", source, { ...ended, ...event });
      const rows = tasks.eventsOfKinds("buoy", ["note"]).filter((row) => row.ref === ref);
      expect(rows.map(({ at: when, data }) => [when, data?.placedTurnBoundary])).toEqual([
        [
          at(7),
          {
            computer: MINI,
            stay: 1,
            sequence: 4,
            type: "turn_ended",
            turn: 2,
            outcome: "done",
            ...kept,
          },
        ],
      ]);
    },
  );
});
