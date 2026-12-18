/**
 * Which local lands name the captain as their sender on the change receipt:
 * only one the captain's merge card click sent (INF-14971). Project files
 * count every land as his whoever sent it (INF-14974), so this decides only
 * whose the receipt says the merge was.
 *
 * A bounded check over every case: each actor a land can run as, with and
 * without a direction behind it, and each intent a quit could have kept
 * for it to resume.
 */
import { expect, it } from "vitest";
import type { DirectionApproval, PendingSettleIntent } from "../storage/taskRecords";
import { landClickedByCaptain, localLandFacts } from "./localLandReceipt";
import type { MergeActor } from "./settleRefusals";

const ACTORS: readonly MergeActor[] = ["captain", "firstmate", "app"];
const DIRECTION: DirectionApproval = {
  cardId: "card-merge-meter",
  id: "direction-merge-small-fixes",
  revision: 1,
  words: "Merge small fixes once their checks pass.",
  head: "a".repeat(40),
  row: 1,
};
const PENDING: readonly (PendingSettleIntent["actor"] | null)[] = [
  null,
  "captain",
  "firstmate",
  "app",
];

/** The only cases the captain's own click sends: straight from the press, or the press resumed after a quit. */
const CLICKED = new Set(["captain/none/none", "captain/none/captain"]);

it("counts a land as the captain's only when the captain's own merge click sent it, in every case", () => {
  const cases: string[] = [];
  for (const actor of ACTORS)
    for (const direction of [undefined, DIRECTION])
      for (const pending of PENDING) {
        const name = `${actor}/${direction ? "direction" : "none"}/${pending ?? "none"}`;
        cases.push(name);
        const byCaptain = landClickedByCaptain(actor, direction, pending && { actor: pending });
        expect(byCaptain, name).toBe(CLICKED.has(name));
      }
  expect(cases).toHaveLength(24);
});

it("stamps the captain only on a land that brought commits in, and names each key so a later land clears an earlier one's", () => {
  const landed = { sha: "b".repeat(40), from: "c".repeat(40) };
  expect(localLandFacts(landed, true)).toEqual({
    mergedSha: landed.sha,
    landedFrom: landed.from,
    landedBy: "captain",
  });
  expect(localLandFacts(landed, false)).toStrictEqual({
    mergedSha: landed.sha,
    landedFrom: landed.from,
    landedBy: undefined,
  });
  expect(localLandFacts(undefined, true)).toStrictEqual({
    mergedSha: undefined,
    landedFrom: undefined,
    landedBy: undefined,
  });
});
