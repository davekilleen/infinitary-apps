import { type SaidPart, said } from "@shared/i18n/said";
import type { TaskService } from "../tasks/taskService";

/**
 * A new conversation does not open: the model the task routed to left
 * every level and no other model where it opens can take it (`routeAgainIfLeft`),
 * or the account that would open the conversation holds its model.
 * The task says why once and its lane holds (`waitsForModel`); a reopen that
 * meets this is no failure and is tried again when that changes.
 */
export class ModelWaitError extends Error {
  constructor(
    message?: string,
    /** The wait's saved fact, when it has one, for a line that shows it later (docs/i18n.md, "Saved facts"). */
    readonly said?: SaidPart,
  ) {
    super(message);
  }
}

/** Says once that a move is saved and its conversation opens when `wait` ends. */
export function noteMovedWaits(
  tasks: Pick<TaskService, "note">,
  taskId: string,
  wait: ModelWaitError,
): void {
  const fact = said("recordNoteCrewMovedNotReopened", { error: wait.said ?? wait.message });
  tasks.note(taskId, fact, { news: true, feed: true, data: { feedLine: true } });
}

/**
 * A conversation opened but was not accepted - it opened on another model
 * than it asked, or its check could not finish - so it took no words and
 * was let go: no delivery happened, and the next open tries again.
 */
export class NotAcceptedError extends Error {}

/** What an open or its check threw, as the conversation not being accepted. */
export function notAccepted(caught: unknown): NotAcceptedError {
  return new NotAcceptedError(caught instanceof Error ? caught.message : String(caught), {
    cause: caught,
  });
}

/**
 * An open that surely opened nothing - it failed here, or its computer
 * answered that nothing opened - on a model it keeps: no words went, so
 * the work goes back unspent as for `NotAcceptedError`, and the failure is
 * still said where an open's failure is said.
 */
export class OpenedNothingError extends NotAcceptedError {}
