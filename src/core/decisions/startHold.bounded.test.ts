/**
 * INF-15301's approved plan, part start-merge-setting, the captain's pick
 * "Set at start; only a named exception or risk rule holds it": the merge
 * offer's hold decision for a task the first mate set at its start to merge
 * by itself under one direction. The offer holds when that direction no
 * longer stands as cited, its kept risk reading is missing or unsure, the
 * change's declared ratings fall outside its merge rule or inside its ask
 * rule, or the merge question answered ask naming it; an unsure, none,
 * abstained or failed answer, or an ask naming another direction, holds
 * nothing. The gate, the batch and the dispatch read the decision through
 * `answerAsks`, which settleOwners.startSetMerge.test.ts drives end to end.
 *
 * A bounded check: every declared rating on every dimension (3^7, and none
 * declared), every reading the reading question can keep or not keep, every
 * kind of answer and every way the cited direction can stand or not.
 */
import { RISK_DIMENSIONS, type RiskDeclaration, type RiskLevel } from "@shared/cards";
import type { DecisionAnswer } from "@shared/decisions";
import { expect, it } from "vitest";
import { type MergeDirection, type RadarReading, startHold } from "./mergeQuestion";

const CITED = { id: "d-meter-fixes", revision: 3 };
const WORDS =
  "In meter, a fix for a broken main or a held batch merges on its own once all checks pass.";

const LEVELS: RiskLevel[] = ["low", "medium", "high"];

/** Every declaration of one level per dimension, and none declared. */
function* declarations(): Generator<RiskDeclaration | undefined> {
  yield undefined;
  const total = LEVELS.length ** RISK_DIMENSIONS.length;
  for (let n = 0; n < total; n++) {
    let rest = n;
    const declared: Partial<RiskDeclaration> = {};
    for (const dimension of RISK_DIMENSIONS) {
      declared[dimension] = { level: LEVELS[rest % LEVELS.length] as RiskLevel, why: "declared" };
      rest = Math.floor(rest / LEVELS.length);
    }
    yield declared as RiskDeclaration;
  }
}

const READINGS: (RadarReading | undefined)[] = [
  undefined,
  "none",
  "unsure",
  "merge-all-low",
  "merge-no-high",
  "ask-any-high",
  "ask-not-all-low",
  ...RISK_DIMENSIONS.map((dimension) => `ask-high-${dimension}` as const),
];

const ANSWERS: (Pick<DecisionAnswer, "outcome" | "value"> | undefined)[] = [
  undefined,
  { outcome: "answered", value: `merge:d:${CITED.id}` },
  { outcome: "answered", value: `ask:d:${CITED.id}` },
  { outcome: "answered", value: "ask:d:d-other" },
  { outcome: "answered", value: "none" },
  { outcome: "answered", value: "unsure" },
  { outcome: "abstained", value: "unsure" },
  { outcome: "failed", value: "unsure" },
];

const STANDS: MergeDirection = {
  ...CITED,
  text: WORDS,
  scope: "meter",
  origin: "captain-turn",
  heard: { from: "turn" },
};
const DIRECTIONS: [string, MergeDirection | undefined][] = [
  ["stands", STANDS],
  ["revised", { ...STANDS, revision: CITED.revision + 1 }],
  ["unheard", { ...STANDS, heard: undefined }],
  ["not the captain's", { ...STANDS, origin: "agent" }],
  ["retired", undefined],
];

/** Whether the change's ratings let the reading's rule merge or make it ask, from its words. */
function ruleHolds(reading: RadarReading, risk: RiskDeclaration | undefined): boolean {
  const levels = risk ? RISK_DIMENSIONS.map((dimension) => risk[dimension].level) : undefined;
  switch (reading) {
    case "merge-all-low":
      return !levels || levels.some((level) => level !== "low");
    case "merge-no-high":
      return !levels || levels.includes("high");
    case "ask-any-high":
      return !levels || levels.includes("high");
    case "ask-not-all-low":
      return !levels || levels.some((level) => level !== "low");
    default: {
      if (!reading.startsWith("ask-high-")) return false;
      const dimension = reading.slice("ask-high-".length) as keyof RiskDeclaration;
      return !risk || risk[dimension].level === "high";
    }
  }
}

it("holds a start-set merge only for the cited direction's own exception or risk rule, for every rating, reading, answer and direction", () => {
  let cases = 0;
  for (const risk of declarations())
    for (const reading of READINGS)
      for (const answer of ANSWERS)
        for (const [state, current] of DIRECTIONS) {
          const expected =
            state !== "stands" ||
            reading === undefined ||
            reading === "unsure" ||
            ruleHolds(reading, risk) ||
            (answer?.outcome === "answered" && answer.value === `ask:d:${CITED.id}`);
          const held = startHold(CITED, current, reading, answer, risk) !== undefined;
          if (held !== expected)
            expect(held, JSON.stringify({ risk, reading, answer, state })).toBe(expected);
          cases++;
        }
  expect(cases).toBe((LEVELS.length ** RISK_DIMENSIONS.length + 1) * 14 * 8 * 5);
});

it("names why it holds: the direction moved, an unclear reading, its risk rule, or the question's ask", () => {
  const allLow = Object.fromEntries(
    RISK_DIMENSIONS.map((dimension) => [dimension, { level: "low", why: "declared" }]),
  ) as RiskDeclaration;
  const askCited = { outcome: "answered" as const, value: `ask:d:${CITED.id}` };
  expect(startHold(CITED, undefined, "none", undefined, allLow)).toBe("changed");
  expect(startHold(CITED, STANDS, "unsure", undefined, allLow)).toBe("unread");
  expect(startHold(CITED, STANDS, "merge-all-low", undefined, undefined)).toBe("risk");
  expect(startHold(CITED, STANDS, "none", askCited, allLow)).toBe("ask");
  expect(startHold(CITED, STANDS, "merge-all-low", undefined, allLow)).toBeUndefined();
});
