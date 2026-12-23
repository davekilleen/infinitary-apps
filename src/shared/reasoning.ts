import { z } from "zod";
import { inLanguage } from "./i18n/current.ts";
import { SOURCE_LANGUAGE } from "./i18n/languages.ts";
import * as m from "./i18n/messages.generated.ts";
import { type SaidPart, saidPart } from "./i18n/said.ts";

/**
 * The reasoning a crewmate's session opened at (FI3-439), as its backend
 * served it: the level after the model's offered levels capped it and Quick
 * care stepped it down, `off` for a model that does not reason, and
 * `default` where the app sets none and the model keeps its own (the Claude
 * client offers no effort on Haiku). `lower` says why it sits below the
 * level the routing table asked for (`docs/routing.md`, "Reasoning effort").
 */
export const reasoningSchema = z.object({
  level: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "default"]),
  lower: z.enum(["quick", "capped"]).optional(),
});
export type Reasoning = z.infer<typeof reasoningSchema>;

const LEVEL_WORD: Record<Reasoning["level"], () => string> = {
  off: m.settingsReasoningNone,
  minimal: m.settingsReasoningMinimal,
  low: m.settingsReasoningLow,
  medium: m.settingsReasoningMedium,
  high: m.settingsReasoningHigh,
  xhigh: m.settingsReasoningExtraHigh,
  max: m.settingsReasoningMax,
  default: m.settingsReasoningModelsOwn,
};

const LEVEL_MESSAGE = {
  off: "settingsReasoningNone",
  minimal: "settingsReasoningMinimal",
  low: "settingsReasoningLow",
  medium: "settingsReasoningMedium",
  high: "settingsReasoningHigh",
  xhigh: "settingsReasoningExtraHigh",
  max: "settingsReasoningMax",
  default: "settingsReasoningModelsOwn",
} as const satisfies Record<Reasoning["level"], string>;

/** A reasoning level's word as a saved fact's blank, worded in the reader's language (docs/i18n.md, "Saved facts"). */
export function reasoningWordPart(level: Reasoning["level"]): SaidPart {
  return saidPart(LEVEL_MESSAGE[level]);
}

/** The summary's word for a reasoning level ("Extra high"), in the app's language. */
export function reasoningWord(reasoning: Reasoning): string {
  return LEVEL_WORD[reasoning.level]();
}

/** The word for a reasoning level inside an English sentence, such as a feed line or a tool's answer. */
export function reasoningWordInEnglish(reasoning: Reasoning): string {
  return inLanguage(SOURCE_LANGUAGE, () => reasoningWord(reasoning));
}

/** Why the reasoning sits below what its level asks, as one sentence; null when it does not. */
export function reasoningNote(reasoning: Reasoning): string | null {
  if (reasoning.lower === "quick") return "Reasoning one step lower for Quick rigor.";
  if (reasoning.lower === "capped") return "Reasoning at the most this model offers.";
  return null;
}
