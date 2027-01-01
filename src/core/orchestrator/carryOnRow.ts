/**
 * The carry-on row for a turn the client began by itself (docs/inbox.md, "The
 * honest retry"): such a turn carries no lane row, so its provider failure
 * would leave nothing to send the crewmate back to its work.
 * `CrewTurns.endTurn` reads both.
 */
import { INBOX_ATTEMPT_MAX, type InboxRow } from "../storage/inboxStore";
import type { CrewCore } from "./crewCore";
import { leavesTaskAsItWas } from "./crewFacts";

/** The row the honest retry releases: one waiting from an earlier such failure, else a new one. */
export function carryOnRow(
  core: CrewCore,
  taskId: string,
  eligible?: (row: InboxRow) => boolean,
): number {
  const waiting = core.options.inbox
    .allFor(taskId)
    .find(
      (row) =>
        row.facts?.kind === "turn-resumed" &&
        row.facts.stopped === "provider" &&
        row.escalatedAt === null &&
        (eligible?.(row) ?? true),
    );
  return waiting?.id ?? leaveCarryOn(core, taskId);
}

/**
 * A lost sign-in failed the turn: one row waits behind the hold on its
 * account, unless its computer already confirmed the sign-in is back.
 */
export function carryOnBehindHold(core: CrewCore, taskId: string): void {
  const rows = core.facts.deliverableRows(taskId, core.now(), undefined, true);
  if (rows.every(leavesTaskAsItWas))
    carryOnRow(core, taskId, (row) => row.attempts < INBOX_ATTEMPT_MAX);
}

function leaveCarryOn(core: CrewCore, taskId: string): number {
  return core.options.inbox.enqueue(taskId, {
    facts: { kind: "turn-resumed", stopped: "provider" },
  });
}
