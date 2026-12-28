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
    {
      wait: "watched checks",
      kind: "checks",
      begin: (tasks) =>
        tasks.delivery.recordChangeEvidence("buoy", {
          headSha: HEAD,
          ciWatch: { head: HEAD, since: at(10), nextAt: at(12), tries: 0 },
        }),
      end: (tasks) => tasks.delivery.recordChangeEvidence("buoy", { ciWatch: undefined }),
    },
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
    db.prepare("DELETE FROM task_events WHERE ref GLOB 'task-wait:*'").run();
    setClock(35);
    const updated = restart();
    updated.noteProgress("buoy", "Read the chart.");
    expect(rowsOf(updated).sort()).toEqual([
      ["backlog began", 10, HOME],
      ["dependency began", 15, HOME],
    ]);
  });

  // The delivery record names this wait, and no link does: its blocker's own writes move it.
  it.each(["done", "dropped"] as const)(
    "ends a wait on a failing check another task fixes as that task closes %s, and begins it again as it reopens",
    (status) => {
      const { tasks, setClock } = started();
      setClock(12);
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
        ["dependency began", 10, HOME],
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
  it("names the first mate's own computer on a turn run there, and keeps the start of one the app quit during", async () => {
    const crewmate = fakeCrewmate();
    let clock = at(0);
    const home = setup(crewmate, { now: () => clock, homeComputer: () => HOME });
    const { taskId } = await home.supervisor.intake.commission({
      title: "Place the buoy",
      intent: { goal: "Place the buoy.", userWords: "Place the buoy." },
    });
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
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

  // A pause lives in the app's memory, and the other computer still says done after it.
  it.each<{
    stop: string;
    before: ("held" | "let-go" | "requested" | "abort-failed")[];
    how: string;
  }>([
    { stop: "a turn nothing stopped", before: [], how: "done" },
    { stop: "a pause", before: ["held"], how: "paused" },
    { stop: "a pause that computer let go on", before: ["held", "let-go"], how: "done" },
    { stop: "an interrupt", before: ["requested"], how: "interrupted" },
    { stop: "an interrupt that failed", before: ["requested", "abort-failed"], how: "done" },
  ])("settles a turn elsewhere after $stop as $how, the app restarted before its end", (each) => {
    const { tasks, restart, setClock } = started(MINI);
    setClock(5);
    tasks.turns.keepTurnStart("buoy", at(5));
    setClock(15);
    for (const effect of each.before)
      if (effect === "held" || effect === "let-go") tasks.turns.noteTurnHold("buoy", effect);
      else
        tasks.turns.recordInterrupt("buoy", {
          actor: "captain",
          mode: "interrupt",
          effect,
          via: "tool",
          decision: null,
        });
    const again = restart();
    setClock(22);
    again.turns.keepTurnEnd("buoy", { from: at(5), outcome: "done", ends: ["that end's row"] });
    // Only the turn before the next one's end was stopped.
    setClock(30);
    again.turns.keepTurnEnd("buoy", { from: at(25), outcome: "done", ends: [] });
    expect(rowsOf(again)).toEqual([
      ["kept", 5, MINI],
      ["started", 5, MINI],
      ...each.before
        .filter((effect) => effect === "held" || effect === "let-go")
        .map((effect) => [effect, 15, MINI]),
      [`ended ${each.how}`, 22, MINI],
      ["ended done", 30, MINI],
    ]);
  });
});
