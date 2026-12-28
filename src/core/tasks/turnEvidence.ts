import {
  PLACED_TURN_BOUNDARY_PREFIX,
  type TaskEvent,
  TURN_EVIDENCE_PREFIX,
} from "../storage/taskEventStore";

/**
 * How the home saw a crewmate's turns (docs/task-record.md, "What is kept of
 * each turn"): internal rows beside the boundaries a computer running work
 * sends, so one read of both can tell whether a turn ran to its end.
 */

/** How a turn ended, as the home settled it (`CrewTurns.endTurn`). */
export type TurnOutcome = "done" | "failed" | "interrupted" | "cut" | "paused";

/** From when the home keeps these rows for a task: earlier turns have none to read. */
export const turnsKeptRef = (taskId: string) => `${TURN_EVIDENCE_PREFIX}kept:${taskId}`;
const TURN_STARTED_PREFIX = `${TURN_EVIDENCE_PREFIX}started:`;
/** The home saw a turn begin; a turn on another computer is measured by that computer's own start. */
export const turnStartedRef = (taskId: string, from: number) =>
  `${TURN_STARTED_PREFIX}${taskId}:${from}`;
/** The app asked a turn on another computer to stop and carry on later. */
export const TURN_HELD_PREFIX = `${TURN_EVIDENCE_PREFIX}held:`;
/** That computer never stopped it, so it went on as if never asked. */
export const TURN_LET_GO_PREFIX = `${TURN_EVIDENCE_PREFIX}let-go:`;
export const TURN_ENDED_PREFIX = `${TURN_EVIDENCE_PREFIX}ended:`;
/** The home moved past events its computer let go of, and never took them. */
export const TURN_PASSED_PREFIX = `${TURN_EVIDENCE_PREFIX}passed:`;

/** A settled turn's row, on the home's clock; its end is the row's own time. */
export type TurnEnded = {
  from: number;
  outcome: TurnOutcome;
  /** The kept boundaries, by `ref`, of every end another computer sent for this turn. */
  ends: string[];
};

/**
 * What stopped a turn on another computer that the running app may no longer
 * remember, since it restarted between the stop and the turn's end: the
 * task's rows since its last settled turn, in the order written. A stop
 * counts only for the turn it met: not one asked before a turn began on
 * `computer`, which kept the work from starting, nor one of a turn whose own
 * end is not among this turn's `ends`. A start alone is no new turn, since
 * the home writes another for the turn it finds running as it comes back.
 */
export function stopOnRecord(
  events: readonly TaskEvent[],
  computer: string,
  ends: readonly string[],
): "paused" | "interrupted" | undefined {
  let begun = false;
  let held = false;
  let interrupted = false;
  for (const event of events) {
    const began =
      event.ref?.startsWith(TURN_STARTED_PREFIX) === true && event.data?.computer === computer;
    const otherEnd =
      event.ref?.startsWith(PLACED_TURN_BOUNDARY_PREFIX) === true && !ends.includes(event.ref);
    if ((began && !begun) || otherEnd) {
      begun = began;
      held = false;
      interrupted = false;
    } else if (event.kind === "interrupted") {
      if (event.data?.effect === "requested") interrupted = true;
      else if (event.data?.effect === "abort-failed") interrupted = false;
    } else if (event.ref?.startsWith(TURN_HELD_PREFIX)) held = true;
    else if (event.ref?.startsWith(TURN_LET_GO_PREFIX)) held = false;
  }
  return held ? "paused" : interrupted ? "interrupted" : undefined;
}
