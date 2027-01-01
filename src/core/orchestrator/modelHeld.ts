import type { SaidPart } from "@shared/i18n/said";
import { type ConversationFacts, conversationWorking } from "../session/conversationRules";
import { INBOX_ATTEMPT_MAX, type InboxStore } from "../storage/inboxStore";
import type { TaskRecord } from "../storage/taskRecords";
import type { CrewCore } from "./crewCore";
import { waitsForItsOpen } from "./crewFacts";
import type { TaskRuntime } from "./crewRuntime";
import type { CrewmateRestart } from "./crewSession";
import type { AccountServeability } from "./idleAccountHolds";
import { spentHoldPart } from "./switchLines";

/** Of `accounts`, the one whose hold on `model` ends first: when a wait for any of them can end. */
export function firstToReset(
  serving: AccountServeability | undefined,
  accounts: readonly string[],
  model: string,
): string | undefined {
  const resets = accounts.flatMap((account) => {
    const hold = serving?.modelHeld?.(account, model);
    return hold ? [{ account, at: hold.resetsAt }] : [];
  });
  return resets.sort((a, b) => a.at - b.at)[0]?.account;
}

/** A standing model hold as heard by the task that cannot open or move onto it. */
export function heldModelPart(
  serving: AccountServeability | undefined,
  account: string,
  model: string,
  now: number,
): SaidPart | undefined {
  const hold = serving?.modelHeld?.(account, model);
  return hold && serving
    ? spentHoldPart({ ...hold, provider: serving.providerName(account), model }, now)
    : undefined;
}

/** A restart on the lane that waited for an open to replace `record.sessionFile`. */
export function waitingRestartRow(
  inbox: Pick<InboxStore, "allFor" | "inFlight">,
  record: Pick<TaskRecord, "id" | "sessionFile">,
): { id: number; restart: CrewmateRestart } | undefined {
  if (!record.sessionFile) return undefined;
  for (const row of [...inbox.allFor(record.id), ...inbox.inFlight(record.id)]) {
    const facts = row.facts;
    if (facts?.kind !== "conversation-restart") continue;
    const restart = facts.restart;
    if (waitsForItsOpen(restart) && restart.from === record.sessionFile)
      return { id: row.id, restart };
  }
  return undefined;
}

/**
 * The restart that opens the task's new conversation, named before the open,
 * which moves the record on from the conversation it replaces. The answer,
 * asked once open, is whether it is still due then: a crash hold keeps it.
 */
export function restartWaitsOf(
  core: Pick<CrewCore, "options" | "now">,
  taskId: string,
): () => boolean {
  const { options, now } = core;
  const record = options.tasks.get(taskId);
  const id = record && waitingRestartRow(options.inbox, record)?.id;
  return () =>
    id !== undefined &&
    options.inbox
      .pending(taskId, now(), { maxAttempts: INBOX_ATTEMPT_MAX })
      .some((row) => row.id === id);
}

/**
 * Whether a move nobody asked for may end this crewmate's client: not while
 * it works, its client's own background work included. A computer that runs
 * work answers from its live session, even for a conversation this home has
 * not taken up, and one out of reach, or too old to be asked, keeps its client.
 */
export async function clientMayEndOf(
  core: Pick<CrewCore, "options" | "tasks">,
  factsOf: (runtime: TaskRuntime) => ConversationFacts,
  taskId: string,
  computer?: string,
): Promise<boolean> {
  const runtime = core.tasks.get(taskId);
  if (!runtime) {
    if (computer && !(await core.options.machines?.letGoIdle(computer, taskId))) return false;
    return !core.tasks.has(taskId);
  }
  const works = () => conversationWorking(factsOf(runtime)) || (runtime.clientJobs ?? 0) > 0;
  if (works()) return false;
  if (runtime.session?.letGoIdle && !(await runtime.session.letGoIdle())) return false;
  // A turn may have begun while that computer answered.
  return core.tasks.get(runtime.id) === runtime && !works();
}
