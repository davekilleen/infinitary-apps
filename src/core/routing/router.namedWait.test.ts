/**
 * Intent: a named model waits for its own reset. For a saved pin, a sibling's
 * reset can shorten the wait only if the failed route skipped that sibling as
 * spent (docs/routing.md, "A start a spent allowance stops").
 */
import { describe, expect, it } from "vitest";
import type { QuotaService } from "../quota/quotaService";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { ModelSlots } from "./modelSlots";
import { Router } from "./router";

describe("Router - what a spent start waits for", () => {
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

  // A pin outside every level is why the start stops; a sibling that no level
  // the start tried holds frees nothing for it.
  it("waits for a spent pin outside every level, not for an unpinned sibling", () => {
    const db = openInMemoryDatabase();
    const settings = new SettingsStore(db);
    settings.setRoutingSettings({
      dynamicRouting: true,
      pins: [{ provider: "openai-codex", id: "gpt-6-sol" }],
    });
    const inFiveHours = Date.now() + 5 * 3_600_000;
    const nextWeek = Date.now() + 7 * 86_400_000;
    const models = [
      { provider: "openai-codex", id: "gpt-6-astra" },
      { provider: "openai-codex", id: "gpt-6-sol" },
    ];
    // The one level that holds a model is below every level a hard task tries.
    const slots = new ModelSlots({
      settings,
      accounts: () => [
        { accountId: "acct-codex", accountLabel: "work", providerId: "openai-codex", models },
      ],
      quotaModels: () => undefined,
    });
    slots.reconcile();
    for (const slot of ["premium", "high", "medium", "low"] as const) {
      slots.setSlotMembership("openai-codex/gpt-6-astra", slot, slot === "low");
      slots.setSlotMembership("openai-codex/gpt-6-sol", slot, false);
    }
    const router = new Router({
      decisions: new DecisionStore(db),
      settings,
      slots,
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
      "rework the sync engine",
      { kind: "unclear", kind_source: "none", intelligence: "high" },
      { placed: { work: [], samples: [], charges: {} } },
    );

    expect(result?.choice).toBeUndefined();
    expect(result?.spent).toMatchObject({ providers: ["openai-codex"], resetsAt: nextWeek });
  });
});
