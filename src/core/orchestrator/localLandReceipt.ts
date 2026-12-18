import type { DirectionApproval, PendingSettleIntent, TaskDelivery } from "../storage/taskRecords";
import type { LocalLanding } from "../workspace/localLand";
import type { MergeActor } from "./settleRefusals";

/**
 * Whether a local land is the captain's own merge card click, which its
 * change receipt names as his (`ChangeReceipt.by`). The app's land under
 * autonomy or a direction is not, nor is the first mate's, even on the
 * captain's recorded words; project files count each of them as his all
 * the same (docs/project-files.md, "Which text runs"). A quit can
 * interrupt the first mate's land while it waits for its crewmate's turn,
 * and it resumes in the captain's name (`SettleService.resumePendingSettles`),
 * so the kept intent's own actor decides then.
 */
export function landClickedByCaptain(
  actor: MergeActor,
  direction: DirectionApproval | undefined,
  pending: Pick<PendingSettleIntent, "actor"> | null | undefined,
): boolean {
  return actor === "captain" && !direction && (pending?.actor ?? "captain") === "captain";
}

/**
 * The delivery facts a local land records for its change's receipt: the
 * commits it brought (`mergedSha` and `landedFrom`) and whose click sent
 * it. Every key is written, so a later land of the same change never keeps
 * an earlier one's range or stamp; a branch already in, merged by hand,
 * names nothing landed.
 */
export function localLandFacts(
  landed: LocalLanding | undefined,
  byCaptain: boolean,
): Pick<TaskDelivery, "mergedSha" | "landedFrom" | "landedBy"> {
  return {
    mergedSha: landed?.sha,
    landedFrom: landed?.from,
    landedBy: landed && byCaptain ? "captain" : undefined,
  };
}
