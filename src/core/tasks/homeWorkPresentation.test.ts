import { expect, it } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import { startHomeWorkPresentation } from "./homeWorkPresentation";
import { seedTask } from "./seedTask";
import { TaskProtocol } from "./taskProtocol";
import type { TaskProtocolOptions } from "./taskProtocolOptions";
import { TaskService } from "./taskService";
import { PRESENTATION_WAIT_MS } from "./workPresentation";

const INSPECTION = {
  id: "crew-1",
  title: "Inspect the input preparation",
  status: "idle",
  outcome: "Inspection recorded; waiting for the next request.",
} as const;

function startPresentation(
  board: Pick<TaskProtocolOptions, "coalesceMs" | "emit" | "nextTurn">,
  before: (tasks: TaskService) => void = () => {},
) {
  const db = openInMemoryDatabase();
  const tasks = new TaskService({ db, now: () => 10_000 });
  before(tasks);
  const runs: { name: string; triggers?: readonly string[] }[] = [];
  const step = <T>(name: string, run: () => T, options?: { triggers?: readonly string[] }) => {
    runs.push({ name, triggers: options?.triggers });
    return run();
  };
  const taskProtocol = new TaskProtocol({
    tasks,
    repos: { get: () => undefined },
    cards: { listOpen: () => [], snapshot: () => [] },
    broadcastEvent: () => {},
    ...board,
  });
  const presentation = startHomeWorkPresentation({
    tasks,
    taskProtocol,
    broadcastEvent: () => {},
    measurePass: () => {},
    step,
    passSteps: { current: () => null },
    eventSeam: { attachPresentation: () => {} },
    inbox: { onChange: () => () => {} },
    ticker: { register: () => () => {} },
  });
  const close = () => {
    presentation.workPresentation.dispose();
    taskProtocol.dispose();
    db.close();
  };
  return { tasks, runs, presentation, close };
}

// INF-15995: the start asked for its pass before the freeze recorder's first
// beat, and on a slow processor the start outlasted the pass's wait, so the
// pass ran inside the start's own stall.
it("runs the start's presentation pass a wait after the start ends, not after its ask", async () => {
  const { runs, presentation, close } = startPresentation(
    { coalesceMs: 60_000, emit: () => {} },
    (tasks) => seedTask(tasks, INSPECTION),
  );
  try {
    // Node runs timers of one length in the order they were set, so this one
    // fires after a pass the start's ask would have set.
    await new Promise((resolve) => setTimeout(resolve, PRESENTATION_WAIT_MS));
    expect(runs).toEqual([]);
    presentation.startEnded();
    await presentation.workPresentation.settled();
    expect(runs).toEqual([{ name: "presentation-refresh", triggers: ["boot"] }]);
  } finally {
    close();
  }
});

// INF-15995: a push builds the board from nothing a page per turn, and a page
// of the build a write in the start asked for shared the turn of boot
// recovery's idle sweep, which held the main thread near the freeze line on a
// slow processor.
it("builds the board a write in the start asked for once the start ends", async () => {
  const pushed: string[] = [];
  let firstPush = () => {};
  const firstPushed = new Promise<void>((resolve) => {
    firstPush = resolve;
  });
  const { tasks, presentation, close } = startPresentation({
    coalesceMs: 0,
    emit: (channel) => {
      pushed.push(channel);
      firstPush();
    },
    // The build's parts run as soon as each is asked for, so a push asked for
    // in the start would finish before the timer below fires.
    nextTurn: (run) => {
      queueMicrotask(run);
      return () => {};
    },
  });
  try {
    seedTask(tasks, INSPECTION);
    // Node runs timers of one length in the order they were set, so this one
    // fires after the push the write would have set.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pushed).toEqual([]);
    presentation.startEnded();
    await firstPushed;
    expect(pushed).toEqual(["inf:tasks"]);
  } finally {
    close();
  }
});
