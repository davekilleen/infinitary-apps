/**
 * Which merges count as the captain's for a file rule's text (INF-8221's
 * approved plan, the captain's file_changes answer: "At once when you merged
 * it; one Apply click otherwise"), and every merge the app makes counts,
 * whoever sent it (INF-14974, the captain's words: "Autonomy merges should
 * count the same as merges I clicked myself"). The receipts come from the
 * real task record: merges the captain's click, the project's autonomy and
 * a standing direction approved, one found merged on the host with no
 * approval, and a change discarded unmerged; in a project that lives only on
 * the computer, a local land the captain's click sent and one the app sent
 * (INF-14971); and on a plain Git host, the push the click or autonomy sent.
 */
import { expect, it } from "vitest";
import {
  HEAD as SETTLE_HEAD,
  settleWorld,
  standingApproval,
  TASK,
} from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { ChangeStore } from "../storage/changeStore";
import { openInMemoryDatabase } from "../storage/db";
import type { MergeAuthorization, TaskDelivery } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { seedProject } from "../workspace/seedProject";
import { captainMergeCommits } from "./captainMerges";

const CAPTAIN_SHA = "1".repeat(40);
const AUTONOMY_SHA = "2".repeat(40);
const LOCAL_SHA = "3".repeat(40);
const LOCAL_FROM = "4".repeat(40);
const APP_LANDED_SHA = "5".repeat(40);
const DIRECTION_SHA = "6".repeat(40);
const OUTSIDE_SHA = "7".repeat(40);
const HEAD = "a".repeat(40);

function approval(issuer: MergeAuthorization["issuer"], number: number, sha: string) {
  return {
    version: 1,
    id: `approval-${number}`,
    generation: 1,
    issuer,
    at: 4_000,
    card: { id: `card-${number}`, offerId: "offer-1", actionId: "merge", interactionId: "click" },
    target: {
      repoId: "harbour",
      host: "github.com",
      owner: "octo",
      name: "harbour",
      prNumber: number,
      branch: `inf/task-${number}`,
      delivery: "direct-pr",
      method: "squash",
    },
    approvedHead: HEAD,
    lineage: [],
    proceedWithOpen: false,
    status: "standing",
    receipt: { head: HEAD, sha, at: 5_000 },
  } satisfies MergeAuthorization;
}

function delivery(number: number): Partial<TaskDelivery> {
  return {
    mode: "direct-pr",
    prNumber: number,
    prUrl: `https://github.com/octo/harbour/pull/${number}`,
    changeLabel: `#${number}`,
    headSha: HEAD,
    ci: "green",
    ciAt: 4_500,
  };
}

it("counts every merge the app made, by the captain's click, autonomy or a direction, never one made outside it or an unmerged change", () => {
  const db = openInMemoryDatabase();
  db.prepare(
    "INSERT INTO repos (id, path, name, added_at, setup_kind, origin, forge_kind, forge_host, delivery, autonomy, kind) VALUES ('harbour', '/fleet/harbour', 'harbour', 1, 'clone', 'https://github.com/octo/harbour.git', 'github', 'github.com', 'direct-pr', 0, 'project')",
  ).run();
  let now = 10_000;
  const tasks = new TaskService({ db, strict: true, now: () => (now += 1_000) });
  const seeded = [
    { id: "clicked", number: 11, merge: approval("captain", 11, CAPTAIN_SHA) },
    { id: "autonomous", number: 12, merge: approval("autonomy", 12, AUTONOMY_SHA) },
    { id: "directed", number: 14, merge: approval("direction", 14, DIRECTION_SHA) },
    // A teammate merged it on the host: the reading names its commit, and no approval of the app's sent it.
    { id: "outside", number: 15, merged: OUTSIDE_SHA },
    { id: "discarded", number: 13 },
  ];
  for (const one of seeded) {
    seedTask(tasks, {
      id: one.id,
      title: `Change ${one.number}`,
      status: "idle",
      repoId: "harbour",
      branch: `inf/task-${one.number}`,
    });
    seedDelivery(tasks, one.id, {
      ...delivery(one.number),
      ...(one.merge ? { mergeAuthorization: one.merge } : {}),
      ...(one.merged ? { ci: "merged", mergedSha: one.merged } : {}),
    });
  }
  tasks.close("discarded", { status: "dropped", reason: "discarded", actor: "captain" });
  const changes = new ChangeStore(db).list();
  expect(changes.map((change) => change.receipt?.outcome ?? null).sort()).toEqual([
    "discarded",
    "merged",
    "merged",
    "merged",
    "merged",
  ]);
  expect(changes.find((change) => change.receipt?.sha === OUTSIDE_SHA)?.receipt?.outcome).toBe(
    "merged",
  );
  expect(
    captainMergeCommits(changes, "harbour")
      .map((merge) => merge.sha)
      .sort(),
  ).toEqual([CAPTAIN_SHA, AUTONOMY_SHA, DIRECTION_SHA]);
  expect(captainMergeCommits(changes, "lighthouse")).toEqual([]);
});

it("counts a local land the captain's click sent and one the app sent, each with the commits it brought", () => {
  const db = openInMemoryDatabase();
  seedProject(db, { id: "tideway", name: "tideway", path: "/fleet/tideway", setupKind: "adopt" });
  const tasks = new TaskService({ db, strict: true, now: () => 10_000 });
  const lands = [
    { id: "clicked", sha: LOCAL_SHA, landedBy: "captain" as const },
    { id: "autonomous", sha: APP_LANDED_SHA },
    // A branch already merged by hand: the land brought nothing in and names no commit.
    { id: "by-hand" },
  ];
  for (const land of lands) {
    seedTask(tasks, {
      id: land.id,
      title: `Land ${land.id}`,
      status: "idle",
      repoId: "tideway",
      branch: `inf/${land.id}`,
    });
    seedDelivery(tasks, land.id, { mode: "local-only", headSha: land.sha ?? HEAD });
    tasks.close(land.id, {
      status: "done",
      reason: "landed",
      actor: "firstmate",
      delivery: {
        landedMode: "fast-forward",
        landedHead: land.sha ?? HEAD,
        ...(land.sha ? { mergedSha: land.sha, landedFrom: LOCAL_FROM } : {}),
        ...(land.landedBy ? { landedBy: land.landedBy } : {}),
      },
    });
  }
  const changes = new ChangeStore(db).list();
  expect(changes.map((change) => change.receipt?.outcome)).toEqual(["merged", "merged", "merged"]);
  expect(
    captainMergeCommits(changes, "tideway").sort((a, b) => a.sha.localeCompare(b.sha)),
  ).toEqual([
    { sha: LOCAL_SHA, from: LOCAL_FROM },
    { sha: APP_LANDED_SHA, from: LOCAL_FROM },
  ]);
});

// Intent: INF-14974, on a plain Git host the push the captain's merge card
// click sends counts as his, every commit from where the default branch
// stood to the head it left it at, and so does the app's merge under
// autonomy ("Autonomy merges should count the same as merges I clicked
// myself"). Through the real settle, consumed approval and change record,
// from the receipt the merge answers.
it.each([
  { who: "the captain's click", issuer: "captain", actor: "captain" },
  { who: "the app under autonomy", issuer: "autonomy", actor: "app" },
] as const)(
  "a plain Git push $who sent counts as the captain's, with its whole range",
  async ({ issuer, actor }) => {
    const world = settleWorld();
    world.live.autonomy = issuer === "autonomy";
    seedDelivery(world.tasks, TASK, { mergeAuthorization: standingApproval({ issuer }) });
    world.merge = async (guard) => {
      const refusal = guard?.beforeDispatch(SETTLE_HEAD);
      return refusal
        ? { ok: false, text: `Cannot merge: ${refusal}` }
        : {
            ok: true,
            text: "Merged on git.example.com.",
            receipt: { head: SETTLE_HEAD, sha: SETTLE_HEAD, from: LOCAL_FROM },
          };
    };

    if (actor === "captain") await world.settle.reportCardSettle(TASK, "merge-pr");
    else await world.kept.runMergeAuthorization(TASK);

    expect(world.tasks.get(TASK)).toMatchObject({ status: "done", closedReason: "merged" });
    const changes = new ChangeStore(world.db).list();
    expect(changes.find((change) => change.taskId === TASK)?.receipt).toMatchObject({
      outcome: "merged",
      sha: SETTLE_HEAD,
      from: LOCAL_FROM,
    });
    expect(captainMergeCommits(changes, "project")).toEqual([
      { sha: SETTLE_HEAD, from: LOCAL_FROM },
    ]);
  },
);
