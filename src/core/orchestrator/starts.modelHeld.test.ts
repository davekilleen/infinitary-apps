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
import { onStage } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import { AUTOMATIC_COMPUTER, placementSnapshotSchema } from "@shared/placement";
import { isPlanCritique, PLAN_CRITIQUE_ACTION } from "@shared/planCritique";
import { isReviewAdvice } from "@shared/reviewAdvice";
import { describe, expect, it, vi } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  type SetupExtras,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { FINDING_HEAD, reviewedFinding } from "../../../tests/helpers/findingBench";
import { noSurfaceProof } from "../../../tests/helpers/liveValidation";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { HEAD, PR } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { initOverflowDir } from "../overflow";
import type { CompletionOffer } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import { seedProject } from "../workspace/seedProject";
import {
  currentCarefulApproval,
  detachedRepairAssessment,
  recordCarefulApproval,
  recordCarefulRepair,
} from "./carefulRepair";
import { PLAN_CRITIQUE_BRIEF_OPENING } from "./planCritiqueWords";
import { REPAIR_ASSESSMENT_BRIEF_OPENING } from "./reviewBrief";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();
initOverflowDir(scratchDir("starts-model-held-overflow-"));

const HELD = { provider: "google-antigravity", id: "gemini-4-hydrogen" };
const OPEN = { provider: "anthropic-claude", id: "claude-opus-5-5" };

/** The working copies made and still standing, but for the named task's own. */
async function copiesLeft({ workspace }: Pick<ReturnType<typeof setup>, "workspace">, but = "") {
  const made = vi.mocked(workspace.createTaskWorktree).mock.calls.map(([taskId]) => taskId);
  const others = [...new Set(made)].filter((taskId) => taskId !== but);
  expect(others).not.toEqual([]);
  const standing = await Promise.all(others.map((taskId) => workspace.workspaceAt(taskId)));
  return standing.filter((copy) => copy !== null);
}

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
    const { supervisor, tasks, sessionSpecs, workspace } = setup(fakeCrewmate(), extras);
    seedTask(tasks, { id: "builder", title: "Fix the footer", status: "running" });
    seedTask(tasks, {
      id: "review",
      parentId: "builder",
      title: "Review the footer",
      prompt: "read it",
      status: "running",
      shape: { kind: "review", basis: "builder" },
    });

    seedDelivery(tasks, "review", { headSha: HEAD });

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
    expect(workspace.createTaskWorktree).toHaveBeenCalledTimes(1);
    expect(vi.mocked(workspace.createTaskWorktree).mock.calls[0]?.[2]).toEqual({ headSha: HEAD });
    expect(sessionSpecs.map((spec) => spec.model)).toEqual([OPEN]);
    expect(tasks.get("review")).toMatchObject({ status: "active" });
  });

  it("reuses the prepared copy on its computer when Automatic retries a held model", async () => {
    const chosen: string[] = [];
    const h = setup(fakeCrewmate(), {
      routedModel: OPEN,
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

    expect(chosen).toEqual(["compared"]);
    expect(h.workspace.createTaskWorktree).toHaveBeenCalledTimes(1);
    expect(h.sessionSpecs.map((spec) => spec.model)).toEqual([OPEN]);
    expect(h.tasks.get("notes")?.placement?.snapshot.orderId).toBe("order-1");
  });

  it("reroutes a plan critique onto an open model with its critique brief and model label", async () => {
    let calls = 0;
    const critic = fakeCrewmate({ model: OPEN });
    const planner = fakeCrewmate();
    const extras: SetupExtras = {
      ...holding,
      crewmates: [critic],
      routedModel: OPEN,
      // First route is for the planner (`OPEN`), second is the critique (`HELD`), third is the retry (`OPEN`).
      onRouteDecide: () => {
        calls += 1;
        extras.routeResult = { choice: calls === 2 ? HELD : OPEN, bucket: "high", rule: "R8" };
      },
    };
    const h = setup(planner, extras);
    seedProject(h.db, {
      id: "meter",
      name: "meter",
      path: scratchDir("infinitary-meter-"),
      origin: "https://github.com/meter-co/meter.git",
      delivery: "direct-pr",
    });
    const { taskId } = await h.supervisor.intake.commission({
      title: "Plan the meter's first paint",
      intent: {
        ...intentOf("plan reading the meter on its first paint"),
        constraints: [{ kind: "read-only" }],
      },
      repoId: "meter",
      shape: { kind: "plan" },
    });
    await tick();
    await h.specs[0]?.onCard?.({
      id: "meter-plan",
      title: "Plan: read the meter on its first paint",
      body: "<p>The plan reads the meter once on the first paint.</p>",
      actions: [
        { id: "build", label: "Build it", default: true },
        { id: "later", label: "Save and defer" },
      ],
    } as never);
    await endTurn(planner, taskId, "The plan is up.");
    await tick();

    const shown = () => h.supervisor.cards.snapshot().find((entry) => entry.taskId === taskId);
    const planCard = shown();
    if (!planCard) throw new Error("no plan card");
    h.supervisor.cardActions.act(planCard.id, PLAN_CRITIQUE_ACTION, "chrome");
    const deadline = process.hrtime.bigint() + 3_000_000_000n;
    for (let round = 0, ticks = 0; critic.promptCalls.length === 0; round += 1) {
      if (process.hrtime.bigint() > deadline) break;
      await new Promise((resolve) => setImmediate(resolve));
      if (round % 50 === 0 && ticks < 40) {
        ticks += 1;
        await tick();
      }
    }

    expect(critic.promptCalls).toHaveLength(1);
    expect(critic.promptCalls[0]).toContain(PLAN_CRITIQUE_BRIEF_OPENING);
    expect(h.tasks.get(taskId)?.delivery?.planCritique?.run).toMatchObject({
      state: "running",
      model: OPEN.id,
    });
    expect(shown()?.body).toContain(OPEN.id);
  });

  it("settles a plan critique as not-run and returns the plan card when no model has room on retry", async () => {
    let calls = 0;
    const planner = fakeCrewmate();
    const extras: SetupExtras = {
      ...holding,
      accountlessServes: () => false,
      routedModel: OPEN,
      onRouteDecide: () => {
        calls += 1;
        extras.routeResult =
          calls === 1
            ? { choice: OPEN, bucket: "high", rule: "R8" }
            : calls === 2
              ? { choice: HELD, bucket: "high", rule: "R8" }
              : { bucket: "high", rule: "R8" };
      },
    };
    const h = setup(planner, extras);
    seedProject(h.db, {
      id: "meter",
      name: "meter",
      path: scratchDir("infinitary-meter-"),
      origin: "https://github.com/meter-co/meter.git",
      delivery: "direct-pr",
    });
    const { taskId } = await h.supervisor.intake.commission({
      title: "Plan the meter's first paint",
      intent: {
        ...intentOf("plan reading the meter on its first paint"),
        constraints: [{ kind: "read-only" }],
      },
      repoId: "meter",
      shape: { kind: "plan" },
    });
    await tick();
    await h.specs[0]?.onCard?.({
      id: "meter-plan",
      title: "Plan: read the meter on its first paint",
      body: "<p>The plan reads the meter once on the first paint.</p>",
      actions: [
        { id: "build", label: "Build it", default: true },
        { id: "later", label: "Save and defer" },
      ],
    } as never);
    await endTurn(planner, taskId, "The plan is up.");
    await tick();

    const shown = () => h.supervisor.cards.snapshot().find((entry) => entry.taskId === taskId);
    const planCard = shown();
    if (!planCard) throw new Error("no plan card");
    h.supervisor.cardActions.act(planCard.id, PLAN_CRITIQUE_ACTION, "chrome");
    const deadline = process.hrtime.bigint() + 1_500_000_000n;
    for (
      let round = 0, ticks = 0;
      h.tasks.get(taskId)?.delivery?.planCritique?.run?.state === "running";
      round += 1
    ) {
      if (process.hrtime.bigint() > deadline) break;
      await new Promise((resolve) => setImmediate(resolve));
      if (round % 50 === 0 && ticks < 40) {
        ticks += 1;
        await tick();
      }
    }

    expect(h.tasks.graph.children(taskId).filter((child) => isPlanCritique(child.shape))).toEqual(
      [],
    );
    expect(h.tasks.get(taskId)?.delivery?.planCritique?.run).toMatchObject({
      state: "not-run",
      notRun: "no-model",
    });
    const card = shown();
    expect(card && onStage(card)).toBe(true);
    expect(card?.body).toContain(m.cardPlanCritiqueNoModel());
    expect(card?.actions.filter((action) => action.critique)).toHaveLength(1);
    expect(await copiesLeft(h, taskId)).toEqual([]);
  });

  it("reroutes a repair assessment with its repair brief, and fails immediately when retry finds no model", async () => {
    const nextHead = "7b6f749c811c430d21066f170643eba803be21ea";
    const baseHead = "1fa47f8f13a0022c4dc4e0dd65b5c1c09a082032";
    const offer: CompletionOffer = {
      cardId: "card-done",
      offerId: "offer-1",
      headSha: HEAD,
      prNumber: PR,
      destination: {
        repoId: "meter",
        origin: "https://github.com/meter-co/meter.git",
        branch: "fm/task-meter",
      },
      at: 20,
    };

    // 1. Rerouted onto OPEN: keeps the repair assessment brief.
    let calls = 0;
    const assessor = fakeCrewmate({ model: OPEN });
    const rerouteExtras: SetupExtras = {
      ...holding,
      routedModel: OPEN,
      onRouteDecide: () => {
        calls += 1;
        rerouteExtras.routeResult = {
          choice: calls === 1 ? HELD : OPEN,
          bucket: "high",
          rule: "R8",
        };
      },
    };
    const rerouted = setup(assessor, rerouteExtras);
    seedProject(rerouted.db, {
      id: "meter",
      name: "meter",
      path: scratchDir("infinitary-meter-"),
      origin: "https://github.com/meter-co/meter.git",
      delivery: "direct-pr",
    });
    seedTask(rerouted.tasks, {
      id: "builder",
      title: "Clarify the meter manual",
      status: "idle",
      repoId: "meter",
      branch: "fm/task-meter",
      shape: { kind: "fix", rigor_ask: "reviewed" },
    });
    seedDelivery(rerouted.tasks, "builder", {
      prNumber: PR,
      prBase: "main",
      reviewSha: HEAD,
      reviewVerdict: "pass",
      completionOffers: [offer],
      liveValidation: noSurfaceProof(HEAD, "docs-review", "No running surface changed."),
    });
    const reroutedBuilder = rerouted.tasks.get("builder");
    if (!reroutedBuilder) throw new Error("no builder");
    recordCarefulApproval(rerouted.tasks, reroutedBuilder, offer, 21);
    const approvedBuilder = rerouted.tasks.get("builder");
    const reroutedApproval = currentCarefulApproval(approvedBuilder);
    if (!approvedBuilder || !reroutedApproval) throw new Error("no careful approval");
    recordCarefulRepair(
      rerouted.tasks,
      approvedBuilder,
      reroutedApproval,
      {
        fromHead: HEAD,
        toHead: nextHead,
        newBase: baseHead,
        impact: "unknown",
        changedPaths: [],
        evidence: "The revised wording might change the example.",
        validation: "Read the example against the manual.",
        generation: 0,
        at: 30,
      },
      true,
    );

    await rerouted.supervisor.settling.kept.runMergeAuthorization("builder");
    const deadline1 = process.hrtime.bigint() + 10_000_000_000n;
    while (assessor.promptCalls.length === 0 && process.hrtime.bigint() < deadline1) {
      await new Promise((resolve) => setImmediate(resolve));
      await tick();
    }
    expect(assessor.promptCalls).toHaveLength(1);
    expect(assessor.promptCalls[0]).toContain(REPAIR_ASSESSMENT_BRIEF_OPENING);
    expect(rerouted.sessionSpecs.map((spec) => spec.model)).toEqual([OPEN]);

    // 2. Unserved retry: discards the assessor row and settles the repair as failed immediately.
    let unservedCalls = 0;
    const unservedAssessor = fakeCrewmate();
    const unservedExtras: SetupExtras = {
      ...holding,
      accountlessServes: () => false,
      routedModel: HELD,
      onRouteDecide: () => {
        unservedCalls += 1;
        unservedExtras.routeResult =
          unservedCalls === 1
            ? { choice: HELD, bucket: "high", rule: "R8" }
            : { bucket: "high", rule: "R8" };
      },
    };
    const unserved = setup(unservedAssessor, unservedExtras);
    seedProject(unserved.db, {
      id: "meter",
      name: "meter",
      path: scratchDir("infinitary-meter-"),
      origin: "https://github.com/meter-co/meter.git",
      delivery: "direct-pr",
    });
    seedTask(unserved.tasks, {
      id: "builder",
      title: "Clarify the meter manual",
      status: "idle",
      repoId: "meter",
      branch: "fm/task-meter",
      shape: { kind: "fix", rigor_ask: "reviewed" },
    });
    seedDelivery(unserved.tasks, "builder", {
      prNumber: PR,
      prBase: "main",
      reviewSha: HEAD,
      reviewVerdict: "pass",
      completionOffers: [offer],
      liveValidation: noSurfaceProof(HEAD, "docs-review", "No running surface changed."),
    });
    const unservedBuilder = unserved.tasks.get("builder");
    if (!unservedBuilder) throw new Error("no builder");
    recordCarefulApproval(unserved.tasks, unservedBuilder, offer, 21);
    const approvedUnserved = unserved.tasks.get("builder");
    const unservedApproval = currentCarefulApproval(approvedUnserved);
    if (!approvedUnserved || !unservedApproval) throw new Error("no careful approval");
    recordCarefulRepair(
      unserved.tasks,
      approvedUnserved,
      unservedApproval,
      {
        fromHead: HEAD,
        toHead: nextHead,
        newBase: baseHead,
        impact: "unknown",
        changedPaths: [],
        evidence: "The revised wording might change the example.",
        validation: "Read the example against the manual.",
        generation: 0,
        at: 30,
      },
      true,
    );

    await unserved.supervisor.settling.kept.runMergeAuthorization("builder");
    const deadline2 = process.hrtime.bigint() + 1_500_000_000n;
    while (
      detachedRepairAssessment(unserved.tasks.get("builder")) !== undefined &&
      process.hrtime.bigint() < deadline2
    ) {
      await new Promise((resolve) => setImmediate(resolve));
      await tick();
    }
    expect(unserved.sessionSpecs).toEqual([]);
    expect(unserved.tasks.graph.children("builder")).toEqual([]);
    expect(detachedRepairAssessment(unserved.tasks.get("builder"))).toBeUndefined();
    expect(currentCarefulApproval(unserved.tasks.get("builder"))).toBeUndefined();
  });

  it("keeps a plan critique retry on its planner's computer without calling Automatic placement or posting a Starting note", async () => {
    let calls = 0;
    const automaticChoose = vi.fn(async () => ({
      wait: { kind: "automatic", words: "Waiting for a computer." },
    }));
    const critic = fakeCrewmate({ model: OPEN });
    const planner = fakeCrewmate();
    const extras: SetupExtras = {
      ...holding,
      crewmates: [critic],
      machines: {
        computers: () => [],
        cutOffOf: () => undefined,
        accountPlace: () => undefined,
      } as unknown as CrewMachines,
      automatic: {
        choose: automaticChoose as unknown as NonNullable<SetupExtras["automatic"]>["choose"],
      },
      routedModel: OPEN,
      onRouteDecide: () => {
        calls += 1;
        extras.routeResult = { choice: calls === 2 ? HELD : OPEN, bucket: "high", rule: "R8" };
      },
    };
    const h = setup(planner, extras);
    const repoPath = join(h.paths.fleetDir, "meter-auto");
    mkdirSync(join(repoPath, ".git"), { recursive: true });
    const repo = seedProject(h.db, {
      id: "meter-auto",
      name: "meter-auto",
      path: repoPath,
      setupKind: "init",
    });
    h.repos.configure(repo.id, { origin: "https://github.com/meter-co/meter.git" });
    h.repos.setRunsOn(repo.id, null);
    const { taskId } = await h.supervisor.intake.commission({
      title: "Plan the meter's first paint",
      intent: {
        ...intentOf("plan reading the meter on its first paint"),
        constraints: [{ kind: "read-only" }],
      },
      repoId: repo.id,
      shape: { kind: "plan" },
    });
    await tick();
    await h.specs[0]?.onCard?.({
      id: "meter-plan",
      title: "Plan: read the meter on its first paint",
      body: "<p>The plan reads the meter once on the first paint.</p>",
      actions: [
        { id: "build", label: "Build it", default: true },
        { id: "later", label: "Save and defer" },
      ],
    } as never);
    await endTurn(planner, taskId, "The plan is up.");
    await tick();
    // Switch the project to Automatic after the planner is running on this computer.
    h.repos.setRunsOn(repo.id, AUTOMATIC_COMPUTER);
    h.events.length = 0;

    const shown = () => h.supervisor.cards.snapshot().find((entry) => entry.taskId === taskId);
    const planCard = shown();
    if (!planCard) throw new Error("no plan card");
    h.supervisor.cardActions.act(planCard.id, PLAN_CRITIQUE_ACTION, "chrome");
    const deadline = process.hrtime.bigint() + 3_000_000_000n;
    for (let round = 0, ticks = 0; critic.promptCalls.length === 0; round += 1) {
      if (process.hrtime.bigint() > deadline) break;
      await new Promise((resolve) => setImmediate(resolve));
      if (round % 50 === 0 && ticks < 40) {
        ticks += 1;
        await tick();
      }
    }

    expect(automaticChoose).not.toHaveBeenCalled();
    expect(critic.promptCalls).toHaveLength(1);
    expect(critic.promptCalls[0]).toContain(PLAN_CRITIQUE_BRIEF_OPENING);
    expect(
      h.events.filter(
        (event) => event.type === "firstmate_note" && event.text.startsWith('Starting "Critique:'),
      ),
    ).toEqual([]);
  });

  // The approved Advise plan: advice prefers a provider other than the
  // reviewer's and the builder's, and reads the builder's version where it is.
  it("reroutes advice on findings away from both providers, at the version it reads and on its builder's computer", async () => {
    const asked: { avoidProvider?: string; avoidAlso?: string }[] = [];
    const extras: SetupExtras = {
      ...holding,
      machines: {
        computers: () => [],
        cutOffOf: () => undefined,
        accountPlace: () => undefined,
        ready: () => false,
        nameOf: () => "Mac mini",
      } as unknown as CrewMachines,
      routedModel: OPEN,
      onRouteDecide: ({ shape, avoidProvider, avoidAlso }) => {
        if (!isReviewAdvice(shape)) return;
        asked.push({ avoidProvider, avoidAlso });
        extras.routeResult = {
          choice: asked.length === 1 ? HELD : OPEN,
          bucket: "high",
          rule: "R8",
        };
      },
    };
    const advisor = fakeCrewmate({ model: OPEN });
    const h = await reviewedFinding({ advisors: [advisor], extras });
    extras.servedProvider = (taskId) => (taskId === h.reviewId ? "xai" : "openai-codex");
    // The project's new work goes elsewhere once the builder runs on this computer.
    h.repos.setRunsOn("harbor", "mini");
    vi.mocked(h.workspace.createTaskWorktree).mockClear();

    h.press();
    expect(await h.briefed()).toContain(`a fresh copy of the builder's change at ${FINDING_HEAD}`);

    expect(asked).toEqual([
      { avoidProvider: "xai", avoidAlso: "openai-codex" },
      { avoidProvider: "xai", avoidAlso: "openai-codex" },
    ]);
    expect(vi.mocked(h.workspace.createTaskWorktree).mock.calls.map((call) => call[2])).toEqual([
      { headSha: FINDING_HEAD },
      { headSha: FINDING_HEAD },
    ]);
    expect(h.run()).toMatchObject({ state: "running", model: OPEN.id });
  });

  it.each([
    ["no model has room on retry", undefined],
    ["the retry is held too", HELD],
  ])("settles advice as not-run and returns the finding card when %s", async (_case, retry) => {
    let calls = 0;
    const extras: SetupExtras = {
      ...holding,
      accountlessServes: () => false,
      routedModel: OPEN,
      onRouteDecide: ({ shape }) => {
        if (!isReviewAdvice(shape)) return;
        calls += 1;
        extras.routeResult = {
          choice: calls === 1 ? HELD : retry,
          bucket: "high",
          rule: "R8",
        };
      },
    };
    const h = await reviewedFinding({ extras });
    vi.mocked(h.workspace.createTaskWorktree).mockClear();

    h.press();
    const deadline = process.hrtime.bigint() + 3_000_000_000n;
    for (let round = 0, ticks = 0; h.run()?.state === "running"; round += 1) {
      if (process.hrtime.bigint() > deadline) break;
      await new Promise((resolve) => setImmediate(resolve));
      if (round % 50 === 0 && ticks < 40) {
        ticks += 1;
        await tick();
      }
    }

    expect(h.run()).toMatchObject({ state: "not-run", notRun: "no-model" });
    expect(h.advices()).toEqual([]);
    expect(h.stacked()).toBe(true);
    expect(h.shown()?.body).toContain(m.cardReviewAdviceNoModel());
    expect(await copiesLeft(h)).toEqual([]);
  });
});
