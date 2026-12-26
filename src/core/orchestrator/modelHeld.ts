import { type Said, said } from "@shared/i18n/said";
import { offeringKey } from "@shared/modelSlots";
import { isHostAssessment } from "@shared/planCritique";
import { accountKeyOn } from "../placed/accountKeys";
import type { PiModelRef } from "../routing/routingEngine";
import { TaskService } from "../tasks/taskService";
import type { CrewCore } from "./crewCore";
import { StartFailure } from "./startSettle";
import type { CrewStarts } from "./starts";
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
    machine: string,
    model: PiModelRef,
    readonly said: Said,
  ) {
    // i18n-exempt: a start's failure, served to the first mate's model and kept as the reason
    super(
      "No eligible account can serve the selected model now. Check your accounts and their allowance in Settings → Intelligence.",
    );
    this.offering = `${machine}/${offeringKey(model)}`;
  }
}

/** No account serves the model a start chose any more, as the pick of its account found. */
export function noAccountServes(machine: string, model: PiModelRef): ModelHeld {
  return new ModelHeld(machine, model, said("recordModelMenuMissUnserved"));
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

// i18n-exempt: intake classifies this saved failure reason; the card renders the typed result.
export const HOST_ASSESSMENT_NO_MODEL = "no model can take it now";

/**
 * Starts a record born active, such as a review, on the model routed for
 * it. Stopped on a model its account holds, it goes on as the queued row it
 * went back to: a queued start chooses again under every rule of its own.
 * A host assessment (plan critique or repair assessment) never waits in the
 * queue: when its retry opens no session, the row is discarded and fails.
 */
export async function startRecordedWithHoldRetry(
  core: CrewCore,
  starts: Pick<CrewStarts, "startTask" | "dispatchQueuedTask">,
  spec: Parameters<CrewStarts["startTask"]>[0],
): Promise<{ taskId: string; crewmate: string }> {
  const { taskId, attachments = [], messageFiles: files = [] } = spec;
  const assessment = isHostAssessment(core.options.tasks.get(taskId)?.shape);
  const start = await starts.startTask(spec);
  if (!start.stopped) {
    if (assessment && !core.tasks.has(taskId)) {
      discardUnstartedAssessment(core, taskId);
      throw new StartFailure(HOST_ASSESSMENT_NO_MODEL);
    }
    return start;
  }
  try {
    await starts.dispatchQueuedTask(taskId, {
      message: { attachments, files },
      stopped: new Set([start.stopped]),
    });
  } catch (caught) {
    if (assessment) {
      discardUnstartedAssessment(core, taskId);
      if (caught instanceof StartFailure && caught.cause instanceof ModelHeld)
        throw new StartFailure(HOST_ASSESSMENT_NO_MODEL, { cause: caught });
    }
    throw caught;
  }
  const running = core.tasks.get(taskId);
  if (assessment && !running) {
    discardUnstartedAssessment(core, taskId);
    throw new StartFailure(HOST_ASSESSMENT_NO_MODEL);
  }
  return { taskId, crewmate: running?.crewmate ?? start.crewmate };
}

function discardUnstartedAssessment(core: CrewCore, taskId: string): void {
  const left = core.options.tasks.get(taskId);
  if (left && !TaskService.isClosed(left)) core.options.tasks.archive.discardFailedSpawn(taskId);
  core.cards.scheduleBroadcast();
  core.facts.broadcastCrewCounts();
}
