/**
 * The carry-on row for a turn the client began by itself (docs/inbox.md, "The
 * honest retry"): such a turn carries no lane row, so its provider failure
 * would leave nothing to send the crewmate back to its work.
 * `CrewTurns.endTurn` reads both.
 */
import type { CrewCore } from "./crewCore";

/** The row the honest retry releases: one waiting from an earlier such failure, else a new one. */
export function carryOnRow(core: CrewCore, taskId: string): number {
  const waiting = core.options.inbox
    .allFor(taskId)
    .find(
      (row) =>
        row.facts?.kind === "turn-resumed" &&
        row.facts.stopped === "provider" &&
        row.escalatedAt === null,
    );
  return waiting?.id ?? leaveCarryOn(core, taskId);
}

/**
 * A lost sign-in failed the turn: one row waits behind the hold on its
 * account. Only behind a hold - with no cut-off standing, nothing ends a wait
 * for the sign-in, so the row would run at once and fail the same way.
 */
export function carryOnBehindHold(core: CrewCore, taskId: string): void {
  if (!core.facts.waitsForTurn(taskId)) leaveCarryOn(core, taskId);
}

function leaveCarryOn(core: CrewCore, taskId: string): number {
  return core.options.inbox.enqueue(taskId, {
    facts: { kind: "turn-resumed", stopped: "provider" },
  });
}
