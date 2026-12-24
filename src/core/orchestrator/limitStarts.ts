import { said, saidLine } from "@shared/i18n/said";
import { TaskService } from "../tasks/taskService";
import { passedTimeLimit } from "../timeLimit";
import { ForgeAuthRequiredError } from "../workspace/forgeAuth";
import type { CrewCore } from "./crewCore";
import type { StartStep } from "./lostStarts";
import { PremiumUnasked } from "./premiumHold";
import { SourceNotHome } from "./sourceHomeHold";
import { StartFailure, type StartSettle, startFailureReason } from "./startSettle";

/**
 * A start a time limit stopped before its crewmate began (docs/task-graph.md,
 * "A start that passed a time limit"). A busy computer passes limits that a
 * quieter minute does not, so the task goes back in line and the app tries it
 * again; the first mate hears only once every try passed one.
 */

/** How many times the app starts a task again after a time limit stopped its start. */
export const START_RETRIES = 3;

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
  return used < START_RETRIES ? { used: used + 1, nextAt: now + RETRY_GAP_MS } : "spent";
}

/** Why a start whose every try passed a time limit could not start, for the first mate. */
export function limitSpentReason(message: string): string {
  // i18n-exempt: a start failure's reason, which the record keeps in English as it keeps every other
  return `it passed a time limit on each of ${START_RETRIES + 1} tries (${message})`;
}

/** A start back in line after it lost a computer or passed a time limit (`CrewStarts.lostAt`). */
export type HeldStart = {
  step?: StartStep;
  device?: string;
  source?: string;
  limits?: LimitTries;
  backlog: boolean;
  ignoreAsk: boolean;
};

/** Puts a start a time limit stopped back in line, from inside a start or outside one. */
export class LimitStarts {
  constructor(
    private readonly core: CrewCore,
    private readonly settle: Pick<StartSettle, "beganNothing">,
    private readonly lostAt: Map<string, HeldStart>,
  ) {}

  backAfterLimit(
    taskId: string,
    limits: LimitTries,
    kept: { backlog: boolean; ignoreAsk: boolean; keepWorkspace: boolean },
  ): void {
    this.lostAt.set(taskId, { limits, backlog: kept.backlog, ignoreAsk: kept.ignoreAsk });
    this.core.options.tasks.starts.returnStart(taskId, {
      kind: "limit",
      ...saidLine(said("taskRecordStartLimitReturned")),
      keepWorkspace: kept.keepWorkspace,
    });
    this.core.cards.scheduleBroadcast();
    this.core.facts.broadcastCrewCounts();
  }

  /**
   * A start a time limit stopped outside `startTask`'s own settle, before its
   * claim or before its working copy began, goes back in line for its next
   * try: undefined then, and the first mate hears nothing. Any other failure,
   * and one whose tries are spent, comes back as the error to settle and tell.
   */
  retryAfterLimit(
    taskId: string,
    caught: unknown,
    options: { backlog?: boolean; ignoreAsk?: boolean } = {},
  ): { failed: unknown } | undefined {
    const record = this.core.options.tasks.get(taskId);
    if (
      !record ||
      TaskService.isClosed(record) ||
      this.core.tasks.has(taskId) ||
      !this.settle.beganNothing(record)
    )
      return { failed: caught };
    const prior = this.lostAt.get(taskId);
    const tries = limitTriesAfter(caught, prior?.limits, this.core.now());
    if (!tries) return { failed: caught };
    if (tries === "spent") {
      this.lostAt.delete(taskId);
      return {
        failed: new Error(limitSpentReason(startFailureReason(caught)), { cause: caught }),
      };
    }
    this.backAfterLimit(taskId, tries, {
      backlog:
        options.backlog === true || record.startPolicy === "on-request" || prior?.backlog === true,
      ignoreAsk: options.ignoreAsk === true || prior?.ignoreAsk === true,
      keepWorkspace: true,
    });
    return undefined;
  }
}
