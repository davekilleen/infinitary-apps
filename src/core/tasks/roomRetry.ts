import type { TaskEvent } from "../storage/taskEventStore";
import type { TaskRecord } from "../storage/taskRecords";

/**
 * What a failed start lacked that the app can see come back: a model with
 * room on the computer the task runs on (docs/task-graph.md, "A start that
 * found no room"). `device` is that computer (`LOCAL_MACHINE_ID` for this
 * Mac); `resets` is when a spent allowance said it resets, absent for a
 * computer with no sign-in that can take the work; `tried` is the room the
 * app last started it again on (`roomKey`), so it never tries the same room
 * twice.
 */
export type StartRoom = { device: string; resets?: number; tried?: string };

/** A failed start's saved notice: its reason, when it failed, and the room it lacked. */
export type SavedStartNotice = { reason: string; at?: number; room?: StartRoom };

function roomOf(value: unknown): StartRoom | undefined {
  if (!value || typeof value !== "object") return undefined;
  const room = value as { device?: unknown; resets?: unknown; tried?: unknown };
  if (typeof room.device !== "string" || room.device.length === 0) return undefined;
  return {
    device: room.device,
    ...(typeof room.resets === "number" ? { resets: room.resets } : {}),
    ...(typeof room.tried === "string" ? { tried: room.tried } : {}),
  };
}

/** The record's saved start notice (`TaskRecord.startNotice`, JSON), or undefined. */
export function savedStartNotice(raw: string | null | undefined): SavedStartNotice | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown; at?: unknown; room?: unknown };
    if (typeof parsed.reason !== "string" || parsed.reason.length === 0) return undefined;
    const room = roomOf(parsed.room);
    return {
      reason: parsed.reason,
      ...(typeof parsed.at === "number" ? { at: parsed.at } : {}),
      ...(room ? { room } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The failed start an unstarted task still carries: open, back on request,
 * with a saved notice (`TaskStarts.returnStart`). Its status and wait line
 * lead with it whatever else it waits on (docs/task-graph.md, "A start that
 * found no room"), since nothing starts it by itself once those waits clear.
 */
export function failedStartOf(
  record: Pick<TaskRecord, "status" | "startPolicy" | "startNotice">,
): SavedStartNotice | undefined {
  if (record.status !== "open" || record.startPolicy !== "on-request") return undefined;
  return savedStartNotice(record.startNotice);
}

/**
 * The saved notice without its room, for a stop that ends the retry: its
 * words then promise no start the app will not make (`roomRetryDue` refuses
 * once a newer stop line exists). Unchanged when no room was saved.
 */
export function noticeWithoutRoom(raw: string | null | undefined): string | null {
  const saved = savedStartNotice(raw);
  if (!saved?.room) return raw ?? null;
  return JSON.stringify({
    reason: saved.reason,
    ...(saved.at === undefined ? {} : { at: saved.at }),
  });
}

/**
 * One room: the model a start would now take there, and the reset the
 * failure named. A spent allowance that comes back at a later reset is a new
 * room even on the same model; the same reading twice is not.
 */
export function roomKey(model: string, resets: number | undefined): string {
  return `${model}|${resets ?? ""}`;
}

/** Whether a stop line is a failed start's own line (`TaskStarts.returnStart`). */
export function isFailedStartLine(line: Pick<TaskEvent, "actor" | "data"> | undefined): boolean {
  return line?.actor === "host" && line.data?.startNotice != null;
}

/**
 * The room the previous failure or retry already tried on `device`: the newest
 * stop line before a new failure is the app's own retry (`roomRetry`) or the
 * last failure's line, whose notice carries what it had tried.
 */
export function triedBefore(
  line: Pick<TaskEvent, "actor" | "data"> | undefined,
  device: string,
): string | undefined {
  const retry = line?.data?.roomRetry as { device?: unknown; key?: unknown } | undefined;
  if (retry?.device === device && typeof retry.key === "string") return retry.key;
  if (!isFailedStartLine(line)) return undefined;
  const room = roomOf((line?.data?.startNotice as { room?: unknown } | undefined)?.room);
  return room?.device === device ? room.tried : undefined;
}

/** What the app weighs before starting a failed task again by itself. */
export type RoomRetryFacts = {
  record: Pick<TaskRecord, "status" | "kind" | "startPolicy" | "startNotice">;
  /** The computer whose reading this is. */
  device: string;
  /** The newest line that stopped or started the task (`TaskEventStore.latestStopLine`). */
  stopLine: Pick<TaskEvent, "actor" | "data"> | undefined;
  /** A go for its start is on its timeline (`TaskStarts.hadGo`). */
  hadGo: boolean;
  /** A start of it is under way now. */
  starting: boolean;
  /** The model a start there would take now, or undefined with no room. */
  model: string | undefined;
};

/**
 * The room to start the task again on, or undefined to leave it waiting.
 * Only a start that failed for a typed want of room on this computer is
 * started again, only while nothing has moved it since that failure - the
 * captain's or the first mate's stop, a Start, a queue or a drop all write a
 * newer stop line - only on a go someone already gave, and once per room.
 */
export function roomRetryDue(facts: RoomRetryFacts): string | undefined {
  const { record } = facts;
  if (record.kind !== "work" || record.status !== "open" || record.startPolicy !== "on-request")
    return undefined;
  const room = savedStartNotice(record.startNotice)?.room;
  if (!room || room.device !== facts.device) return undefined;
  if (!isFailedStartLine(facts.stopLine) || !facts.hadGo || facts.starting) return undefined;
  if (facts.model === undefined) return undefined;
  const key = roomKey(facts.model, room.resets);
  return key === room.tried ? undefined : key;
}
