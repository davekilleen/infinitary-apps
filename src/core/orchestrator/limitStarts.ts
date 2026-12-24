import { passedTimeLimit } from "../timeLimit";
import { ForgeAuthRequiredError } from "../workspace/forgeAuth";
import { PremiumUnasked } from "./premiumHold";
import { SourceNotHome } from "./sourceHomeHold";
import { StartFailure } from "./startSettle";

/**
 * A start a time limit stopped before its crewmate began (docs/task-graph.md,
 * "A start that passed a time limit"). A busy computer passes limits that a
 * quieter minute does not, so the task goes back in line and the app tries it
 * again; the first mate hears only once every try passed one.
 */

/** How many times the app starts a task again after a time limit stopped its start. */
export const LIMIT_RETRIES = 3;

/**
 * How long after a limit the next try waits. The ready sweep also runs at
 * each close and allowance reading, so without a wait a busy minute, the one
 * that passed the limit, would spend every try.
 */
export const RETRY_GAP_MS = 60_000;

/** The tries a start's limits have used, and the earliest the next may begin. */
export type LimitTries = { used: number; nextAt: number };

/**
 * What a failed start's time limit leaves: the tries used, counting the one it
 * now gets, or `spent` once it has had them all. Undefined when no limit
 * stopped it, or when it waits on something a new try would not change.
 */
export function limitTriesAfter(
  caught: unknown,
  before: LimitTries | undefined,
  now: number,
): LimitTries | "spent" | undefined {
  if (
    caught instanceof StartFailure ||
    caught instanceof ForgeAuthRequiredError ||
    caught instanceof PremiumUnasked ||
    caught instanceof SourceNotHome ||
    !passedTimeLimit(caught)
  )
    return undefined;
  const used = before?.used ?? 0;
  return used < LIMIT_RETRIES ? { used: used + 1, nextAt: now + RETRY_GAP_MS } : "spent";
}

/** Why a start whose every try passed a time limit could not start, for the first mate. */
export function limitSpentReason(message: string): string {
  // i18n-exempt: a start failure's reason, which the record keeps in English as it keeps every other
  return `it passed a time limit on each of ${LIMIT_RETRIES + 1} tries (${message})`;
}
