import type { MergeReview } from "@shared/mergeReview";
import { describe, expect, it } from "vitest";
import { type SettleWorld, settleWorld } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { ForgePull } from "../forge";
import { seedTask } from "../tasks/seedTask";
import { seedProject } from "../workspace/seedProject";

/**
 * The rule (the weekly reach audit's finding; the goal: "A task that reviews
 * or checks someone else's pull request can close while that pull request
 * stays open, and the proof refusal only names a pull request the task
 * itself opened"): the first mate's own close as done is held by an open
 * pull request only when the task opened it - its own branch's, one its
 * open_change opened on another branch, or one open_change opened in another
 * project the app manages - never by one it only reviewed or checked, from a
 * contributor's fork or another branch of its own project, whichever of them
 * the task read last.
 * A bounded check: every mix of those five pull requests below, each absent
 * or in each state it can read, with each present one as the task's current
 * selection, closed through the real settle owners over a real task record.
 * The expected answer is worked out from the case, never from the code.
 */

type Opened = "none" | "open" | "merged";
type Reviewed = "none" | "open";
type Case = {
  own: Opened;
  /** Its open_change opened a pull request from another branch of its project. */
  opened: Opened;
  /** Its open_change opened a pull request in another project the app manages. */
  elsewhere: "none" | "open";
  /** It reviewed a contributor's pull request from their fork. */
  fork: Reviewed;
  /** It reviewed a pull request from another branch of its project. */
  branch: Reviewed;
  /** The pull request the task read last; "own" leaves no review selected. */
  current: "own" | "opened" | "elsewhere" | "fork" | "branch" | "none";
};

const TASK = "bounded";
const BRANCH = "fm/task-bounded";
const OWN = 71;
const OWN_HEAD = "a".repeat(40);

function review(number: number, more: Partial<MergeReview>): MergeReview {
  return {
    id: `mr-${number}`,
    kind: "github",
    host: "github.com",
    owner: "o",
    name: "meter",
    number,
    headSha: String(number).padStart(40, "c"),
    headRepo: "o/meter",
    base: "main",
    branch: `branch-${number}`,
    method: "squash",
    title: `Pull request ${number}`,
    at: 900 + number,
    ...more,
  };
}

/** As `ChangePublication.selectOpened` keeps them, and `check_change` pull for the rest. */
const REVIEWS = {
  opened: review(57, { branch: "release-please--branches--main", opened: true }),
  elsewhere: review(7, {
    repoId: "dotfiles",
    owner: "octo",
    name: "dotfiles",
    headRepo: "octo/dotfiles",
    branch: "fm/dotfiles-aliases",
    opened: true,
  }),
  fork: review(164, { headRepo: "contributor/meter", headRepoId: 991, branch: "whole-paste" }),
  branch: review(165, { branch: "keep-last-row" }),
} as const;
type Reviewer = keyof typeof REVIEWS;

function pull(number: number, headSha: string, state: "open" | "merged"): ForgePull {
  return state === "open"
    ? { number, state, merged: false, headSha, base: "main", readiness: "clean" }
    : {
        number,
        state: "closed",
        merged: true,
        mergedSha: "b".repeat(40),
        headSha,
        base: "main",
        readiness: "clean",
      };
}

const OPENED: Opened[] = ["none", "open", "merged"];
const REVIEWED: Reviewed[] = ["none", "open"];
const CASES: Case[] = OPENED.flatMap((own) =>
  OPENED.flatMap((opened) =>
    (["none", "open"] as const).flatMap((elsewhere) =>
      REVIEWED.flatMap((fork) =>
        REVIEWED.flatMap((branch) => {
          const present = (
            [
              ["own", own],
              ["opened", opened],
              ["elsewhere", elsewhere],
              ["fork", fork],
              ["branch", branch],
            ] as const
          )
            .filter(([, state]) => state !== "none")
            .map(([name]) => name);
          return (present.length ? present : (["none"] as const)).map((current) => ({
            own,
            opened,
            elsewhere,
            fork,
            branch,
            current,
          }));
        }),
      ),
    ),
  ),
);

function caseWorld(c: Case): SettleWorld {
  const world = settleWorld();
  seedProject(world.db, {
    id: "dotfiles",
    name: "dotfiles-private",
    path: "/not-mounted/dotfiles",
    origin: "https://github.com/octo/dotfiles.git",
    delivery: "direct-pr",
  });
  seedTask(world.tasks, {
    id: TASK,
    title: "Ship the meter release",
    status: "idle",
    repoId: "project",
    repoDir: "/not-mounted/project",
    worktreeDir: "/not-mounted/bounded",
    branch: BRANCH,
    outcome: "The release is ready.",
  });
  world.live.pull = undefined;
  // The task's own pull request is read before any other, as `pr_opened` records it.
  if (c.own !== "none") {
    seedDelivery(world.tasks, TASK, { prNumber: OWN, headSha: OWN_HEAD });
    world.live.pulls.push(pull(OWN, OWN_HEAD, c.own));
  }
  const kept: MergeReview[] = [];
  for (const name of Object.keys(REVIEWS) as Reviewer[]) {
    const state = c[name];
    if (state === "none") continue;
    kept.push(REVIEWS[name]);
    world.live.pulls.push(pull(REVIEWS[name].number, REVIEWS[name].headSha, state));
  }
  if (kept.length) {
    const selected = c.current === "own" || c.current === "none" ? undefined : REVIEWS[c.current];
    seedDelivery(world.tasks, TASK, {
      mergeReviews: [...kept].sort((a, b) => b.at - a.at),
      ...(selected
        ? { prNumber: selected.number, headSha: selected.headSha, checkTarget: selected }
        : {}),
    });
  }
  seedDelivery(world.tasks, TASK, { finishedAt: 950 });
  return world;
}

/** Each pull request the task opened that reads open: the ones its close waits on. */
function expectedOpen(c: Case): number[] {
  return [
    ...(c.own === "open" ? [OWN] : []),
    ...(c.opened === "open" ? [REVIEWS.opened.number] : []),
    ...(c.elsewhere === "open" ? [REVIEWS.elsewhere.number] : []),
  ];
}

const name = (c: Case): string =>
  `own ${c.own}, opened ${c.opened}, elsewhere ${c.elsewhere}, fork ${c.fork}, branch ${c.branch}, current ${c.current}`;

describe("the close as done waits only on pull requests the task opened", () => {
  it.each(CASES.map((c) => ({ c, label: name(c) })))("$label", async ({ c }) => {
    const world = caseWorld(c);
    const answer = await world.done.close(TASK, {
      why: "finished",
      evidence: "The release reads ready on the bench.",
    });
    const open = expectedOpen(c);
    const named = [...answer.text.matchAll(/its own pull request #(\d+)/g)].map((match) =>
      Number(match[1]),
    );
    if (open.length) {
      expect(answer).toMatchObject({ ok: false });
      expect(answer.text).toContain("Soft hold proof");
      expect(named.length).toBeGreaterThan(0);
      for (const number of named) expect(open).toContain(number);
      expect(world.tasks.get(TASK)?.status).not.toBe("done");
    } else {
      expect(answer.text).not.toContain("is still open");
      expect(answer).toMatchObject({ ok: true });
      expect(world.tasks.get(TASK)?.status).toBe("done");
      const close = world.tasks.timeline(TASK).find((event) => event.data?.deliveryFacts);
      const facts = JSON.stringify(close?.data?.deliveryFacts ?? []);
      expect(facts).not.toContain(`#${REVIEWS.fork.number}`);
      expect(facts).not.toContain(`#${REVIEWS.branch.number}`);
    }
  });
});
