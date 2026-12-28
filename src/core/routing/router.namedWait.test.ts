/**
 * Intent: a model the captain named waits for that model's own reset, since a
 * sibling held for a shorter limit frees nothing for it (docs/routing.md,
 * "A start a spent allowance stops").
 */
import { describe, expect, it } from "vitest";
import type { QuotaService } from "../quota/quotaService";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { Router } from "./router";

describe("Router - waiting for a named spent model", () => {
  it("waits for a named spent model's own reset, not an earlier one of its sibling", () => {
    const db = openInMemoryDatabase();
    const settings = new SettingsStore(db);
    const inFiveHours = Date.now() + 5 * 3_600_000;
    const nextWeek = Date.now() + 7 * 86_400_000;
    const models = [
      { provider: "openai-codex", id: "gpt-6-astra" },
      { provider: "openai-codex", id: "gpt-6-sol" },
    ];
    const router = new Router({
      decisions: new DecisionStore(db),
      settings,
      quota: {
        latest: () => undefined,
        latestModels: () => ({
          generatedAt: "now",
          models: [
            {
              provider: "codex",
              id: "gpt-6-astra",
              label: "GPT-6 Astra",
              effectivePercentRemaining: 0,
              resetsAtMs: inFiveHours,
            },
            {
              provider: "codex",
              id: "gpt-6-sol",
              label: "GPT-6 Sol",
              effectivePercentRemaining: 0,
              resetsAtMs: nextWeek,
            },
          ],
        }),
      } as unknown as QuotaService,
      availableModels: () => models,
    });
    const result = router.decide(
      "task-1",
      "add a settings row",
      {
        kind: "unclear",
        kind_source: "none",
        override_model_id: "openai-codex/gpt-6-sol",
      },
      {
        placed: { work: [], samples: [], charges: {} },
      },
    );
    expect(result?.choice).toBeUndefined();
    expect(result?.spent?.resetsAt).toBe(nextWeek);
  });
});
