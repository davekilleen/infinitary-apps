import { type Said, said, saidLine } from "@shared/i18n/said";
import { offeringKey } from "@shared/modelSlots";
import { isHostAssessment } from "@shared/planCritique";
import { accountKeyOn } from "../placed/accountKeys";
import type { PiModelRef } from "../routing/routingEngine";
import type { TaskRecord } from "../storage/taskRecords";
import type { DispatchInput } from "../tasks/taskStarts";
import type { CrewCore } from "./crewCore";
import { spentHoldPart } from "./switchLines";

/**
 * A start stopped before its conversation opened: the account it would open
 * on holds the model as used up, or no account serves the model any more.
 * Its model was chosen before the refusal that spent it was known, and
 * making the working copy alone can take minutes. The start chooses again
 * (`CrewStarts.dispatchOnce`); one stopped on the same `offering` twice
 * fails in these words, since choosing again gave nothing new.
 */
export class ModelHeld extends Error {
  /** The model on the computer it would have run on, which another start there reads the same. */
  readonly offering: string;

  constructor(
    readonly machine: string,
    model: PiModelRef,
    readonly said: Said,
    readonly retryEligible = false,
  ) {
    // i18n-exempt: a start's failure, served to the first mate's model and kept as the reason
    super(
      "No eligible account can serve the selected model now. Check your accounts and their allowance in Settings → Intelligence.",
    );
    this.offering = retryOfferingKey(machine, model);
  }
}

export function retryOfferingKey(machine: string, model: PiModelRef): string {
  return `${machine}/${offeringKey(model)}`;
}

/** No account serves the model a start chose any more, as the pick of its account found. */
export function noAccountServes(
  machine: string,
  model: PiModelRef,
  retryEligible = false,
): ModelHeld {
  return new ModelHeld(machine, model, said("recordModelMenuMissUnserved"), retryEligible);
}

/**
 * Throws `ModelHeld` when the account a start is about to open on holds its
 * model as used up, alone or with the whole account. Read at the factory's
 * open, on every computer, since a hold can begin at any step before it.
 */
export function stopHeldModel(
  core: CrewCore,
  taskId: string,
  accountId: string | undefined,
  model: PiModelRef | undefined,
): void {
  const serveability = core.facts.serveability();
  if (!serveability || !accountId || !model) return;
  const account = accountKeyOn(core.options.tasks.get(taskId)?.deviceId ?? null, accountId);
  const whole = serveability.cutOff(account);
  const alone = serveability.modelHeld?.(account, model.id);
  const hold =
    whole?.class === "no_headroom" ? whole : alone ? { ...alone, model: model.id } : undefined;
  if (!hold) return;
  const provider = serveability.providerName(account);
  throw new ModelHeld(
    core.facts.machineOf(taskId),
    model,
    spentHoldPart({ provider, ...hold }, core.now()),
  );
}

export function returnHeldStart(
  core: CrewCore,
  taskId: string,
  record: TaskRecord | undefined,
  held: ModelHeld,
  prepared: DispatchInput["workspace"] & { fromSource: boolean },
): void {
  const retained = Boolean(record?.shape?.held_start_copy);
  core.options.tasks.starts.returnStart(taskId, {
    kind: "retry",
    ...saidLine(held.said),
    ...(!retained && prepared.branch && !isHostAssessment(record?.shape) ? { prepared } : {}),
  });
  // Automatic may choose another computer only before the task owns a copy.
  if (!prepared.branch && !retained && record?.placement && core.placement.automaticFor(record))
    core.options.tasks.placement.clearPlacement(taskId, record.placement.snapshot.orderId);
}
