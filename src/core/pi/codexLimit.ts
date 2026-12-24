import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CutOff } from "@shared/authFailure";

const CODEX_PROVIDER_ID = "openai-codex";
const SPENT_DIAGNOSTIC = "codex_usage_limit";

/**
 * The least a hold lasts. The service can still refuse at the reset it named,
 * and a hold already past would send the work straight back to it.
 */
const SHORTEST_HOLD_MS = 60_000;

/**
 * What a Codex request over HTTP is refused with, whole: Pi replaces the
 * answer's typed body with this sentence, so its words are all that is left
 * of the reset. Pi writes it for every 429, and only a spent allowance names
 * a time, so the sentence without one is not a match.
 */
const HTTP_REFUSAL =
  /^You have hit your ChatGPT usage limit(?: \([^)]*\))?\. Try again in ~(\d+) min\.$/;

/** A spent allowance as the Codex service's own event said it, with its reset (epoch ms) when named. */
export type CodexLimit = { resetsAt?: number };

/**
 * Reads the Codex service's `usage_limit_reached` from a raw stream event,
 * whose reset Pi's error text leaves out. A transient `rate_limit_exceeded`
 * and a plan without the model (`usage_not_included`) are not it.
 */
export function readCodexLimit(provider: string, event: unknown): CodexLimit | undefined {
  if (provider !== CODEX_PROVIDER_ID) return undefined;
  const raw = record(event);
  const error =
    raw?.type === "error"
      ? record(raw.error)
      : raw?.type === "response.failed"
        ? record(record(raw.response)?.error)
        : undefined;
  if (error?.type !== "usage_limit_reached" && error?.code !== "usage_limit_reached")
    return undefined;
  const seconds = error.resets_at;
  return typeof seconds === "number" && Number.isFinite(seconds)
    ? { resetsAt: seconds * 1000 }
    : {};
}

/**
 * Keeps the limit on the failed message as one of Pi's own diagnostics, which
 * the copies made of a failed turn carry along (`failedTurns.ts`).
 */
export function rememberCodexLimit(message: AssistantMessage, limit: CodexLimit): void {
  message.diagnostics = [
    ...(message.diagnostics ?? []),
    { type: SPENT_DIAGNOSTIC, timestamp: Date.now(), details: { ...limit } },
  ];
}

/** The typed cut-off of a failed Codex message, when a spent allowance is what failed it. */
export function codexCutOff(
  message: unknown,
  provider: string | undefined,
  now = Date.now(),
): CutOff | undefined {
  if (provider !== CODEX_PROVIDER_ID) return undefined;
  const failed = message as Partial<AssistantMessage> | undefined;
  if (failed?.stopReason !== "error") return undefined;
  const typed = failed.diagnostics?.find((entry) => entry.type === SPENT_DIAGNOSTIC);
  if (typed) {
    const resetsAt = typed.details?.resetsAt;
    return {
      class: "no_headroom",
      ...(typeof resetsAt === "number"
        ? { resetsAt: Math.max(resetsAt, now + SHORTEST_HOLD_MS) }
        : {}),
    };
  }
  const minutes = HTTP_REFUSAL.exec(failed.errorMessage ?? "")?.[1];
  if (minutes === undefined) return undefined;
  // Pi rounds to the nearest minute, so one more keeps the hold from ending early.
  return { class: "no_headroom", resetsAt: now + (Number(minutes) + 1) * 60_000 };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}
