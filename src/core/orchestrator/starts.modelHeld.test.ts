/**
 * A start stopped just before its conversation opens, because its account
 * holds the model as used up by then (`stopHeldModel`). Intent: the hold is
 * checked again just before a conversation opens, and the start is routed
 * again if it stands, so work never starts on a model whose allowance has run
 * out (docs/quota.md, "Which account serves"). The whole core moves such a start in
 * `core.usedUpGemini.integration.test.ts`; these are the rules it keeps on
 * the way, through the crew harness (tests/helpers/crewHarness.ts).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CrewMachines } from "@core/placed/crewMachines";
import { AUTOMATIC_COMPUTER, placementSnapshotSchema } from "@shared/placement";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  type SetupExtras,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { seedTask } from "../tasks/seedTask";
import { seedProject } from "../workspace/seedProject";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

const HELD = { provider: "google-antigravity", id: "gemini-4-hydrogen" };
const OPEN = { provider: "anthropic-claude", id: "claude-opus-5-5" };

/** One account per provider, the Antigravity one holding its model as used up. */
const holding = {
  accounts: {
    selectForSpawn: (_task: string, provider: string) => `acct_${provider}`,
    reselectForResume: async () => ({ changed: false }),
    labelOf: () => undefined,
  },
  serveability: {
    cutOff: () => undefined,
    modelHeld: (account: string, model: string) =>
      account === `acct_${HELD.provider}` && model === HELD.id
        ? { since: 1, resetsAt: Date.now() + 7_200_000, limit: "Gemini Models" }
        : undefined,
    providerName: () => "Antigravity",
  },
} satisfies SetupExtras;

describe("a start whose account holds the model it chose", () => {
  it("stops for good when choosing again gives the same model", async () => {
    const { supervisor, tasks, sessionSpecs } = setup(fakeCrewmate(), {
      ...holding,
      routedModel: HELD,
    });
    seedTask(tasks, { id: "notes", title: "Tidy the notes", status: "queued" });

    await supervisor.starts.startQueuedNow("notes");
    await tick();

    expect(sessionSpecs).toEqual([]);
    expect(tasks.get("notes")).toMatchObject({
      status: "open",
      startNotice: expect.stringContaining("No eligible account can serve the selected model now."),
    });
  });

  it("chooses again for a review away from its builder's provider", async () => {
    const asked: (string | undefined)[] = [];
    const extras: SetupExtras = {
      ...holding,
      routedModel: { provider: "openai-codex", id: "gpt-6-sol" },
      onRouteDecide: ({ avoidProvider }) => {
        asked.push(avoidProvider);
        extras.routeResult = { choice: OPEN, bucket: "high", rule: "R8" };
      },
    };
    const { supervisor, tasks, sessionSpecs } = setup(fakeCrewmate(), extras);
    seedTask(tasks, { id: "builder", title: "Fix the footer", status: "running" });
    seedTask(tasks, {
      id: "review",
      title: "Review the footer",
      prompt: "read it",
      status: "running",
      shape: { kind: "review", basis: "builder" },
    });

    await supervisor.starts.startRecorded({
      taskId: "review",
      title: "Review the footer",
      brief: "read it",
      repoId: null,
      routed: { choice: HELD, bucket: "high", rule: "R8" },
      fresh: true,
    });
    await tick();

    expect(asked).toEqual(["openai-codex"]);
    expect(sessionSpecs.map((spec) => spec.model)).toEqual([OPEN]);
    expect(tasks.get("review")).toMatchObject({ status: "active" });
  });

  it("compares the computers again for a task on Automatic", async () => {
    const chosen: string[] = [];
    const h = setup(fakeCrewmate(), {
      ...holding,
      // No other computer is set up, and every account is this one's.
      machines: {
        computers: () => [],
        cutOffOf: () => undefined,
        accountPlace: () => undefined,
      } as unknown as CrewMachines,
      automatic: {
        choose: async (record) => {
          // A computer it still held from the first choice is not compared again.
          chosen.push(record.placement ? "kept" : "compared");
          const model = chosen.length === 1 ? HELD : OPEN;
          h.tasks.placement.commitPlacement(record.id, () =>
            placementSnapshotSchema.parse({
              version: 1,
              at: Date.parse("2026-12-03T20:40:00Z"),
              computerId: null,
              computerName: "This computer",
              physicalComputerId: "b".repeat(64),
              orderId: `order-${chosen.length}`,
              demand: { cpu: 0.5, memoryBytes: 2 * 1024 ** 3 },
              model,
              acceptedFallback: false,
              requirements: { tools: [] },
              candidateCount: 1,
              candidates: [],
            }),
          );
          return { computerId: null, routed: { choice: model, bucket: "high", rule: "R8" } };
        },
      },
    });
    const path = join(h.paths.fleetDir, "example");
    mkdirSync(join(path, ".git"), { recursive: true });
    const repo = seedProject(h.db, { id: "example", name: "example", path, setupKind: "init" });
    h.repos.configure(repo.id, { origin: "https://github.com/infinitary-labs/example.git" });
    h.repos.setRunsOn(repo.id, AUTOMATIC_COMPUTER);
    seedTask(h.tasks, {
      id: "notes",
      title: "Tidy the notes",
      repoId: repo.id,
      status: "queued",
    });

    await h.supervisor.starts.startQueuedNow("notes");
    await tick();

    expect(chosen).toEqual(["compared", "compared"]);
    expect(h.sessionSpecs.map((spec) => spec.model)).toEqual([OPEN]);
    expect(h.tasks.get("notes")?.placement?.snapshot.orderId).toBe("order-2");
  });
});
