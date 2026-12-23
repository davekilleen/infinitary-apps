import { describe, expect, it } from "vitest";
import type { TaskGate, TaskRecord } from "../storage/taskRecords";
import { gateOwnerWords } from "./gateOwner";

/**
 * The rule (INF-15889's plan, part refusal-ways, and INF-16161): for every
 * live task and every gate it can carry, the owner a close refusal names is
 * the one that really ends the wait - the captain for a parked decision or
 * a crewmate's wait on them, the app for a time, an outside event its rule
 * watches, an app update, a running job's check-back or an allowance reset
 * on open work, and no one for an allowance reset on started work, since
 * only open work's start sweep ends one (docs/task-graph.md, "Gates on
 * active rows").
 * A bounded check: every live status, every gate shape a writer sets and
 * with or without a crewmate's wait on the captain, 2 × 9 × 2 = 36 cases.
 */

const UNTIL = Date.UTC(2026, 11, 20, 23, 0);

type Shape = {
  name: string;
  gate: TaskGate | null;
  checkBack?: true;
  ends: "captain" | "app" | "allowance" | "none";
};

/** Each gate as the writer named beside it sets it. */
const SHAPES: Shape[] = [
  { name: "no gate", gate: null, ends: "none" },
  // `IdleLadder.syncCaptainGate` and a parked decision.
  { name: "a parked decision", gate: { kind: "captain", ref: "card-meter-park" }, ends: "captain" },
  // `TaskService.turns.hold` on started work, `start_after` at_time on open work.
  {
    name: "a timed hold",
    gate: { kind: "at-time", until: UNTIL, reason: "the nightly run" },
    ends: "app",
  },
  // `HoldRules.watchStart`, a wait with no time that its rule's event ends.
  {
    name: "an outside event",
    gate: { kind: "at-time", reason: "the deploy run", ref: "rule-deploy-run" },
    ends: "app",
  },
  // `HoldRules` through `TaskService.turns.hold`, a hold an app update ends sooner.
  {
    name: "an app update",
    gate: { kind: "at-time", until: UNTIL, update: { device: "mac-studio", version: "0.8.21" } },
    ends: "app",
  },
  // A report's check-back on a running job.
  { name: "a check-back", gate: { kind: "at-time", until: UNTIL }, checkBack: true, ends: "app" },
  // `reasoningWaitGate`, a level's allowance.
  {
    name: "a level's allowance",
    gate: { kind: "quota-reset", ref: "bucket:high" },
    ends: "allowance",
  },
  // A level with no model placed (`ReasoningHolds.holdForReasoning`).
  {
    name: "an empty level",
    gate: { kind: "quota-reset", ref: "bucket:premium", cause: "empty" },
    ends: "allowance",
  },
  // `start_after` when_quota_resets naming a provider.
  {
    name: "a provider's allowance",
    gate: { kind: "quota-reset", ref: "openai-codex" },
    ends: "allowance",
  },
];

const STATUSES = ["open", "active"] as const;

type Case = { status: (typeof STATUSES)[number]; shape: Shape; captainWait: boolean };

function everyCase(): Case[] {
  return STATUSES.flatMap((status) =>
    SHAPES.flatMap((shape) => [false, true].map((captainWait) => ({ status, shape, captainWait }))),
  );
}

/** The owner the rule names, worked out from the case. */
function expectedOwner({ status, shape, captainWait }: Case): "captain" | "other" | undefined {
  if (captainWait || shape.ends === "captain") return "captain";
  if (shape.ends === "app") return "other";
  if (shape.ends === "allowance") return status === "open" ? "other" : undefined;
  return undefined;
}

function recordOf({
  status,
  shape,
  captainWait,
}: Case): Pick<TaskRecord, "gate" | "status" | "delivery"> {
  return {
    status,
    gate: shape.gate,
    delivery: {
      mode: "direct-pr",
      ...(shape.checkBack
        ? { checkBack: { at: UNTIL - 3_600_000, until: UNTIL, waitingFor: "the nightly build" } }
        : {}),
      ...(captainWait
        ? { captainWait: { at: UNTIL - 7_200_000, reason: "which meter vendor to keep" } }
        : {}),
    },
  };
}

describe("a close refusal names the owner each gate really has", () => {
  it("names that owner for every live status, gate and captain wait", () => {
    const cases = everyCase();
    expect(cases).toHaveLength(36);
    const wrong = cases.flatMap((c) => {
      const named = gateOwnerWords(recordOf(c))?.owner;
      const want = expectedOwner(c);
      return named === want
        ? []
        : [
            `${c.status}, ${c.shape.name}, captain wait ${c.captainWait}: named ${named}, want ${want}`,
          ];
    });
    expect(wrong).toEqual([]);
  });
});
