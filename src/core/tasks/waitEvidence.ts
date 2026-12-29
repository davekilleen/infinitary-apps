import type { TaskWait } from "@shared/taskWaits";
import { z } from "zod";
import { type TaskEvent, WAIT_EVIDENCE_PREFIX } from "../storage/taskEventStore";
import type { TaskRecord } from "../storage/taskRecords";
import { taskWaitsOf } from "./taskWaits";

/**
 * When a started task's recorded waits began and ended (docs/task-record.md,
 * "Which waits are kept"): the record holds only the waits that stand now,
 * and a hold that runs out or a new turn clears one with no event of its
 * own, so the writer keeps a row as each begins and ends.
 */

const KINDS = ["backlog", "hold", "check-back", "dependency", "run", "checks", "captain"] as const;
type WaitKind = (typeof KINDS)[number];

const waitRowSchema = z.object({
  /** The wait's own identity: its run and attempt, its blocker, or the moment that names it. */
  id: z.string(),
  kind: z.enum(KINDS),
  state: z.enum(["began", "ended"]),
});
export type WaitRow = z.infer<typeof waitRowSchema>;

export type RecordedWait = {
  id: string;
  kind: WaitKind;
  /** When the record itself says it began; absent where it names no time. */
  since?: number;
};

/** The waits a started task's record names now, by the owner the live view reads (`taskWaitsOf`). */
export function recordedWaits(
  record: TaskRecord,
  holding: Parameters<typeof taskWaitsOf>[0]["holding"],
  /** When each task it waits on was recorded, by key, as the board dates it (`waitsSince`). */
  since: Readonly<Record<string, number>>,
  /** When its timed hold was set (`TaskWriter.timedHoldLine`). */
  heldSince: number | undefined,
): RecordedWait[] {
  if (record.status !== "active") return [];
  const waits = taskWaitsOf({
    record,
    holding,
    since,
    // A check-back's own time stands whether or not a job runs beside it.
    facts: { job: false, timerOwned: true },
    decision: false,
  }).flatMap((wait) => recorded(wait, heldSince) ?? []);
  const captain = record.delivery?.captainWait;
  return captain
    ? [...waits, { id: `captain:${captain.at}`, kind: "captain", since: captain.at }]
    : waits;
}

function recorded(wait: TaskWait, heldSince?: number): RecordedWait | undefined {
  switch (wait.kind) {
    case "dependency":
      return { id: wait.id, kind: "dependency", ...sinceOf(wait) };
    case "checks":
    case "run":
      return { id: wait.id, kind: wait.kind, ...sinceOf(wait) };
    case "job":
      return { id: `check-back:${wait.since}`, kind: "check-back", ...sinceOf(wait) };
    case "backlog":
      return { id: `backlog:${wait.since}`, kind: "backlog", ...sinceOf(wait) };
    case "start":
      // Its own `since` can date a start wait from before the task ran.
      return {
        id: `hold:${wait.next?.at}`,
        kind: "hold",
        ...(heldSince === undefined ? {} : { since: heldSince }),
      };
    default:
      return undefined;
  }
}

const sinceOf = ({ since }: TaskWait) => (since === undefined ? {} : { since });

type EvidenceEvent = Pick<TaskEvent, "at" | "kind" | "data" | "ref">;

function rowOf(event: EvidenceEvent): WaitRow | undefined {
  if (event.kind !== "note" || !event.ref?.startsWith(WAIT_EVIDENCE_PREFIX)) return undefined;
  const parsed = waitRowSchema.safeParse(event.data?.taskWait);
  return parsed.success ? parsed.data : undefined;
}

/** The waits whose newest row says they began, from a task's rows in the order written. */
export function openWaits(events: readonly EvidenceEvent[]): RecordedWait[] {
  const open = new Map<string, RecordedWait>();
  for (const event of events) {
    const row = rowOf(event);
    if (row?.state === "began") open.set(row.id, { id: row.id, kind: row.kind });
    else if (row) open.delete(row.id);
  }
  return [...open.values()];
}

/** Every wait a task's rows name, standing or ended. */
export const waitIdsOf = (events: readonly EvidenceEvent[]): string[] =>
  events.flatMap((event) => rowOf(event)?.id ?? []);
