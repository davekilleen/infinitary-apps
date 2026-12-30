import { execFileSync } from "node:child_process";
import { type ValidationScenario, validationAssignment } from "@shared/liveValidation";
import { describe, expect, it, vi } from "vitest";
import { noSurfaceProof } from "../../../tests/helpers/liveValidation";
import { insertTask, setup } from "../../../tests/helpers/prCiHarness";
import { opens, original, saved, storyFixture } from "../../../tests/helpers/savedStory";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { NO_MISTAKES_ATTESTATION_PREFIX, NO_MISTAKES_SIGNATURE } from "../forge";

// Integration cohort (docs/test-cohorts.md): real git at the run's own
// priority, the slowest test (the first, which loads the file's modules)
// 1.44 s at its fastest of five Mac runs, so five times fits vitest's 5 s
// default and the file sets no budget.

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// The review record at the end of a published story (docs/forge.md, "No-mistakes' attestation").
describe("the review record at the end of a published story", () => {
  // INF-1793, the captain: "it's my intended design to have infinitary's careful rigor be counted
  // as no-mistakes in those PR enforcements". Since INF-1876 the records decide, not the care's
  // name: a passed review and accepted live proof at the version write the lines at any care.
  // INF-7476, the captain's answer A: "Only where the project's checks read it, with no new
  // setting"; a crewmate asks for it where a failed check kept outside those files reads it.
  it.each([
    ["reviewed", true, undefined, true],
    ["standard", true, undefined, true],
    ["reviewed", false, undefined, false],
    ["reviewed", false, true, true],
  ] as const)(
    "INF-1793: a %s story, checks naming the record %s and a crewmate's ask %s, carries no-mistakes' attestation: %s",
    async (rigor, checksRead, record, carried) => {
      const at = await saved();
      at.tasks.placement.setDevice("ab12cd34", null);
      at.repos.configure(at.tasks.get("ab12cd34")!.repoId!, { rigor });
      at.forge.checksReadRecord = async () => checksRead;
      seedDelivery(at.tasks, "ab12cd34", {
        reviewVerdict: "pass",
        reviewSha: original,
        liveValidation: noSurfaceProof(original),
      });
      const title = "fix: explain the publication recovery";
      at.tasks.delivery.updateChangePresentation("ab12cd34", (current) => ({
        ...current!,
        revisions: [...current!.revisions, { ...at.story, revision: 2, title }],
      }));
      const ask = record ? { record } : {};
      await at.service.publication.open("ab12cd34", { title, presentation: 2, ...ask });
      const body = at.forge.change?.body ?? "";
      expect(at.tasks.delivery.changePresentation("ab12cd34")?.published?.revision).toBe(2);
      expect(body).not.toContain("infinitary-story");
      expect(body.includes(NO_MISTAKES_SIGNATURE)).toBe(carried);
      const start =
        body.indexOf(NO_MISTAKES_ATTESTATION_PREFIX) + NO_MISTAKES_ATTESTATION_PREFIX.length;
      expect(start >= NO_MISTAKES_ATTESTATION_PREFIX.length).toBe(carried);
      if (!carried) return;
      expect(JSON.parse(body.slice(start, body.indexOf(" -->", start)))).toEqual({
        head_sha: original,
        steps: [
          { step: "review", status: "completed" },
          { step: "test", status: "completed" },
          { step: "document", status: "completed" },
        ],
        producer: "infinitary",
      });
    },
  );
});

describe("the publication gate for a code-only review", () => {
  async function reviewedWithoutLiveProof({
    rigor = "quick",
    olderReview = false,
    omitted = [],
  }: {
    rigor?: "quick" | "standard" | "reviewed";
    olderReview?: boolean;
    omitted?: readonly string[];
  } = {}) {
    const at = setup();
    const { repo } = await at.repos.setup({ kind: "init", name: "review-only" });
    at.repos.configure(repo.id, { delivery: "direct-pr", rigor });
    const taskId = "ab12cd34";
    const branch = `fm/task-${taskId}`;
    insertTask(at.tasks, { repoId: repo.id, repoDir: repo.path, worktreeDir: repo.path, branch });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", repo.path, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        { encoding: "utf8" },
      ).trim();
    const base = git("rev-parse", "HEAD");
    git("switch", "-q", "-c", branch);
    git("commit", "--allow-empty", "-m", "fix: share the story");
    const head = git("rev-parse", "HEAD");
    const story = { ...storyFixture(), base, head };
    at.readHead.mockResolvedValue(head);
    at.forge.change = null;
    Object.assign(at.forge, {
      branchHead: async () => head,
      attachments: {
        destination: async () => story.destination,
        upload: async () => {
          throw new Error("No upload expected");
        },
      },
      openChange: async (input: { branch: string; title: string; body: string }) => {
        at.forge.calls.push(`openChange ${input.branch} ${input.title}`);
        at.forge.change = { ...at.forge.opened, ...input, headSha: head };
        return at.forge.change;
      },
    });
    const reviewHead = olderReview ? base : head;
    at.tasks.delivery.recordLiveValidation(
      taskId,
      {
        kind: "review",
        head: reviewHead,
        revision: 0,
        code: "clear",
        coverage: "missing",
        coverageReason: "There is no live validation plan.",
        effects: [],
        omitted: [...omitted],
        verdict: "inconclusive",
        reason: "The review covered code only.",
      },
      {
        head: reviewHead,
        assignment: validationAssignment(undefined, reviewHead),
        reviewer: "independent-reviewer",
      },
    );
    seedDelivery(at.tasks, taskId, { reviewVerdict: "pass", reviewSha: reviewHead });
    return { at, story, taskId, branch };
  }

  it("opens a Quick pull request after code review alone without attesting to live proof", async () => {
    const { at, story, taskId, branch } = await reviewedWithoutLiveProof();
    at.forge.checksReadRecord = async () => true;
    const validation = at.tasks.get(taskId)?.delivery?.liveValidation;
    const walk = await at.service.mergeCard.walk(taskId, {
      ...story,
      version: 2,
      title: "fix: share the story",
      checked: [{ check: "Independent code review", result: "Passed." }],
    });
    expect(walk.stop).toBeUndefined();
    expect(walk.ready?.head).toBe(story.head);
    expect(opens(at)).toBe(1);
    expect(at.tasks.delivery.changePresentation(taskId, branch)?.published?.number).toBe(42);
    expect(at.forge.change?.body).not.toContain(NO_MISTAKES_SIGNATURE);
    expect(at.tasks.get(taskId)?.delivery?.liveValidation).toEqual(validation);
  });

  it.each([
    ["Default rigor", { rigor: "standard" }],
    ["Careful rigor", { rigor: "reviewed" }],
    ["a review at an earlier version", { olderReview: true }],
    ["an omitted live scenario", { omitted: ["check-missing"] }],
  ] as const)("keeps the proof hold with %s", async (_case, setup) => {
    const { at, story, taskId } = await reviewedWithoutLiveProof(setup);
    const walk = await at.service.mergeCard.walk(taskId, story);
    expect(walk.stop).toMatchObject({ step: "proof", by: "crewmate" });
    expect(opens(at)).toBe(0);
  });

  it.each(["required", "supplementary", "empty"] as const)(
    "keeps the Quick proof hold when the validation plan is %s and has no run",
    async (importance) => {
      const { at, story, taskId } = await reviewedWithoutLiveProof();
      const scenarios: ValidationScenario[] =
        importance === "empty"
          ? []
          : [
              {
                id: "open-settings",
                importance,
                source: "Settings opens from the keyboard.",
                action: "Use the Settings shortcut.",
                expected: "Settings opens.",
                adverse: "An open menu does not swallow the shortcut.",
                environment: "Isolated app home.",
                signal: "The Settings window has focus.",
                boundary: "Desktop keyboard navigation.",
              },
            ];
      at.tasks.delivery.recordLiveValidation(
        taskId,
        { kind: "plan", previousRevision: 0, reason: "Record the validation plan.", scenarios },
        { head: story.head },
      );
      const walk = await at.service.mergeCard.walk(taskId, story);
      expect(walk.stop).toMatchObject({ step: "proof", by: "crewmate" });
      expect(opens(at)).toBe(0);
    },
  );

  it("keeps the Quick proof hold when a no-surface run still needs review", async () => {
    const { at, story, taskId } = await reviewedWithoutLiveProof();
    seedDelivery(at.tasks, taskId, {
      liveValidation: { ...noSurfaceProof(story.head), reviews: [] },
    });
    const walk = await at.service.mergeCard.walk(taskId, story);
    expect(walk.stop).toMatchObject({ step: "proof", by: "reviewer" });
    expect(opens(at)).toBe(0);
  });
});
