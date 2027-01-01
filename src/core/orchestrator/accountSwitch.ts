import { type Said, said, saidLine, saidPart } from "@shared/i18n/said";
import { failureSaid } from "@shared/i18n/saidError";
import { offeringKey, type Slot } from "@shared/modelSlots";
import { CLAUDE_PROVIDER_ID, isOneActiveProvider } from "@shared/providers";
import { accountKeyOn, parseAccountKey } from "../placed/placedAccounts";
import type { ServedPool } from "../routing/computerPool";
import { LOCAL_MACHINE_ID } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import { moveHoldsLane } from "./computerMoveEligibility";
import { briefCarriesPictures } from "./crewBrief";
import { serveabilityOf } from "./crewFacts";
import type { MoveAsk, TaskRuntime } from "./crewRuntime";
import type { CrewmateSpec } from "./crewSession";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import { heldModelPart } from "./modelHeld";
import { ModelWaitError, noteMovedWaits } from "./moveErrors";
import { reviewAvoids } from "./reviewAvoids";
import { spentMoveLine } from "./switchLines";
import type { TaskMovesHost } from "./taskMoves";

export type AccountSwitchDeps = {
  options: Pick<
    CrewSupervisorOptions,
    "tasks" | "router" | "accounts" | "inbox" | "machines" | "broadcastEvent" | "serveability"
  >;
  host: Pick<
    TaskMovesHost,
    | "now"
    | "machineOf"
    | "queuedShape"
    | "runtime"
    | "releaseForMove"
    | "moveWaits"
    | "moveWaitsThere"
    | "forgetRuntime"
    | "clearSignInCard"
    | "resumeTask"
    | "restartWaits"
    | "clientMayEnd"
    | "carryOn"
    | "deliverPendingToTask"
    | "broadcastCrewCounts"
  >;
  /** Tasks moving now (`TaskMoves.isMoving`), shared with every other move. */
  moving: Set<string>;
  effortFor(
    record: TaskRecord,
    model: { provider: string; id: string },
    level: Slot,
  ): NonNullable<CrewmateSpec["thinkingLevel"]>;
  providerName(provider: string): string;
  servedThere(machine: string, taskId: string): Promise<ServedPool | undefined> | undefined;
  moveToProvider(taskId: string, ask: MoveAsk): Promise<void>;
};

/**
 * The task, the account it moves to, and optional context: `fromLabel` names
 * the spent account when the host moves it by itself (`ClaudeRunoutMoves`),
 * or with `holdsModel` the one whose hold on the task's model stopped it,
 * and only that move waits for what the task's client runs;
 * `queueIfBusy` queues the switch for after the current turn if mid-turn.
 * `asked` is a move asked for this task (a carry-on move, `MoveAsk.carryOn`):
 * the asker is the actor, its line names no provider but the spent
 * allowance it moved off (`ranOut`), and the crash hold
 * goes unless the ask keeps it, as `TaskMoves.runMove` answers it;
 * `deliver: false` leaves what waits on the lane to an open that delivers
 * its own rows (`TaskMoves.switchBeforeOpen`).
 */
export type SwitchMove = [
  taskId: string,
  accountId: string,
  ranOut?: {
    fromLabel?: string;
    holdsModel?: true;
    fromOffer?: true;
    queueIfBusy?: boolean;
    disconnect?: true;
    asked?: Pick<MoveAsk, "by" | "keepCrashHold" | "ranOut">;
    deliver?: false;
  },
];

/**
 * Move an idle task to another account of the provider it runs on
 * (docs/claude-client.md, "Moving work between Claude accounts"). A task on a
 * computer that runs work moves only to another of that computer's own
 * accounts, named by its key (`accountKey`). For spread providers (Claude),
 * the conversation carries on; for one-active providers (Antigravity), a new
 * conversation opens on the target account, and if the target's model list
 * lacks the task's current model, the task routes again at its level (handing
 * cross-provider replacements to `TaskMoves.runMove` rather than binding a
 * foreign model to the target account). A move the host makes, one a card
 * offered and every one on a computer that runs work is saved and said, a
 * model routed again included, only once the target was accepted
 * (`MoveTarget.accepted`), so a hold that begins meanwhile leaves the task as
 * it was; a move asked for this task is saved first and waits out the hold.
 */
export async function switchTaskAccount(
  deps: AccountSwitchDeps,
  ...[taskId, accountId, ranOut]: SwitchMove
): Promise<{ ok: boolean; said: Said }> {
  const { options, host, moving } = deps;
  const record = options.tasks.get(taskId);
  if (record?.status !== "active") return { ok: false, said: said("crewmateSwitchNotRunning") };
  const task = `${record.key || record.id} "${record.title}"`;
  // First, before any reading of where it runs: those readings are of the computer it leaves.
  // The `account-switch` door: a move that holds the stay let go of the
  // conversation, and opening it again on the new account would hold it on
  // the computer the move leaves; one that landed opens its new
  // conversation first (docs/helper/stay-holder.md).
  if (
    options.tasks.stays.door(taskId, "account-switch").kind !== "pass" ||
    moveHoldsLane(record.shape?.computer_move, false)
  )
    return { ok: false, said: said("crewmateSwitchMoving", { task }) };
  const machine = host.machineOf(taskId);
  const there = parseAccountKey(accountId);
  if (machine !== (there?.deviceId ?? LOCAL_MACHINE_ID))
    return { ok: false, said: said("crewmateSwitchElsewhere", { task }) };
  const current = there ? options.machines?.accountOf(machine, taskId) : record.accountId;
  if (current === accountId)
    return { ok: false, said: said("crewmateSwitchAlreadyThere", { task }) };
  // Use on holds for every move, the captain's click included.
  if (options.accounts?.allowsTask?.(accountId, taskId) === false)
    return { ok: false, said: said("crewmateSwitchNotForProject", { task }) };
  const routed = options.router?.servedChoice(taskId);
  if (!routed) return { ok: false, said: said("crewmateSwitchNoModel", { task }) };
  if (moving.has(taskId)) return { ok: false, said: said("crewmateSwitchMoving", { task }) };
  const runtime = host.runtime(taskId);
  if (runtime?.turn.busy) {
    if (ranOut?.queueIfBusy) {
      runtime.turn.queueAccountSwitch({
        providerId: routed.model.provider,
        fallbackAccountId: accountId,
        ...(ranOut.disconnect ? { disconnect: true as const } : {}),
      });
      return { ok: true, said: said("crewmateSwitchAfterTurn", { task }) };
    }
    return { ok: false, said: said("crewmateSwitchBusy", { task }) };
  }
  // Read before the task counts as moving, since a waiting move is tried at each sync.
  const byItself = ranOut?.fromLabel !== undefined && !ranOut.disconnect && !ranOut.asked;
  const waits = { ok: false, said: said("crewmateSwitchRunsCommands", { task }) };
  if (byItself && !ranOut?.holdsModel && host.moveWaits(taskId)) return waits;
  moving.add(taskId);
  let crossProviderMove: MoveAsk | undefined;
  let label = accountId;
  let saved = false;
  try {
    const thereSignIns = there
      ? await options.machines?.signInsOf(machine).catch(() => null)
      : null;
    const targetProvider = there
      ? thereSignIns?.accounts.find((row) => row.id === there.accountId)?.providerId
      : options.accounts?.providerOf?.(accountId, null);
    if (targetProvider && targetProvider !== routed.model.provider) {
      return { ok: false, said: said("crewmateSwitchOtherProvider", { task }) };
    }
    label = there
      ? (thereSignIns?.accounts.find((row) => row.id === there.accountId)?.label ?? there.accountId)
      : (options.accounts?.labelOf?.(accountId) ?? accountId);
    if (
      byItself &&
      !ranOut?.holdsModel &&
      ((await host.moveWaitsThere(taskId)) || host.moveWaits(taskId))
    )
      return waits;
    // The account's hold can change between showing the card and saving the move.
    // A computer that runs work names a task's account only once a conversation
    // opened on it, so a move there cannot be saved to wait out the hold.
    const holdOn = (model: { provider: string; id: string }) =>
      there || (ranOut?.fromOffer && model.provider === CLAUDE_PROVIDER_ID)
        ? heldModelPart(serveabilityOf(options), accountId, model.id, host.now())
        : undefined;
    const held = holdOn(routed.model);
    if (held) return { ok: false, said: held };
    // Decide "lacks the model" from the target account's model list alone,
    // never from allowance or sign-in state.
    let targetModel = routed.model;
    let targetSlot = routed.slot;
    let recordChoice: (() => void) | undefined;
    const lacksModel = (() => {
      if (there) {
        const listed = thereSignIns?.served?.find(
          (entry) => entry.accountId === there.accountId,
        )?.models;
        if (!listed || listed.length === 0) return false;
        return !listed.some(
          (entry) => entry.provider === routed.model.provider && entry.id === routed.model.id,
        );
      }
      return options.accounts?.offersModel?.(accountId, routed.model, null) === false;
    })();
    if (lacksModel && options.router) {
      const router = options.router;
      const pool = there ? await deps.servedThere(machine, taskId) : undefined;
      const images = briefCarriesPictures(options.tasks, taskId, record.shape ?? undefined);
      const { override_model_id: _named, ...shape } = host.queuedShape(record);
      const avoids = reviewAvoids(router, { shape, parentId: record.parentId });
      const rerouted = await router.inOrder(async () => {
        const prepared = await router.prepare({
          ...(pool ? { pool } : {}),
          ...avoids,
          images,
        });
        const preview = router.preview(record.prompt, shape, { ...prepared, taskId });
        const choice = preview.result.choice;
        if (!choice || preview.requiresReasoningWait) return { kind: "none" as const };
        if (choice.provider !== routed.model.provider) {
          return { kind: "cross" as const, model: offeringKey(choice) };
        }
        const holds = holdOn(choice);
        if (holds) return { kind: "held" as const, holds };
        recordChoice = () => router.commit(taskId, preview);
        return {
          kind: "same" as const,
          model: { provider: choice.provider, id: choice.id },
          slot: preview.result.servedBucket ?? preview.result.bucket,
        };
      });
      if (rerouted.kind === "none") {
        return { ok: false, said: said("crewmateSwitchNoModel", { task }) };
      }
      if (rerouted.kind === "held") return { ok: false, said: rerouted.holds };
      if (rerouted.kind === "cross") {
        // Hand cross-provider reroutes to TaskMoves.runMove after releasing `moving`.
        crossProviderMove = {
          by: ranOut?.asked?.by ?? "captain",
          model: rerouted.model,
          keepCrashHold: true,
          ...(ranOut?.asked?.ranOut ? { ranOut: ranOut.asked.ranOut } : {}),
        };
        return { ok: true, said: said("crewmateSwitchDone", { task, account: label }) };
      }
      targetModel = rerouted.model;
      targetSlot = rerouted.slot;
    }
    if (ranOut?.holdsModel && !(await host.clientMayEnd(taskId, there?.deviceId)))
      return { ok: false, said: said("crewmateSwitchBusy", { task }) };
    // Its computer may have let the conversation go and taken it up again while the switch read
    // the accounts there: what was checked above says nothing of that one.
    const live = host.runtime(taskId);
    if (live && live !== runtime) return { ok: false, said: said("crewmateSwitchBusy", { task }) };
    const told = live ? host.releaseForMove(live) : undefined;
    if (live) host.forgetRuntime(taskId);
    const oneActive = isOneActiveProvider(targetModel.provider);
    const switched = saidLine(
      ranOut?.disconnect || ranOut?.asked
        ? said("crewmateSwitchDone", { task, account: label })
        : ranOut?.fromLabel
          ? said(ranOut.holdsModel ? "crewmateHeldModelMoved" : "crewmateClaudeRanOutMoved", {
              from: ranOut.fromLabel,
              account: label,
            })
          : oneActive
            ? said("crewmateAccountSwitchedNewConversation", { account: label })
            : said("crewmateClaudeSwitched", { account: label }),
    );
    const line = spentMoveLine(switched, ranOut?.asked?.ranOut, host.now(), true);
    const save = () => {
      if (saved) return;
      saved = true;
      // What waits was held to the account it left: its spent allowance's
      // reset, and the attempts it spent there. The new account takes it now.
      // A switch the host made or one asked account-wide (a card naming the
      // tasks on a spent account, a pin, a queued switch) keeps a crash hold:
      // only a move asked for this task (`TaskMoves.requestMove`, a carry-on's
      // account way included) answers it.
      const keepCrashHold = ranOut?.asked ? ranOut.asked.keepCrashHold === true : true;
      options.tasks.atomic(
        () => {
          recordChoice?.();
          options.tasks.placement.recordMove(taskId, {
            model: targetModel,
            accountId: there ? null : accountId,
            actor:
              ranOut?.disconnect || ranOut?.fromLabel ? "host" : (ranOut?.asked?.by ?? "captain"),
            text: line.text,
            data: {
              moved: { from: record.model, to: offeringKey(targetModel), accountId },
              said: line.said,
            },
          });
        },
        () => {
          host.clearSignInCard(taskId);
          options.inbox.holds.movedProvider(taskId, { keepCrashHold });
        },
      );
    };
    const sameModel = targetModel === routed.model;
    const chosenByHost = (ranOut?.fromLabel || ranOut?.fromOffer) && !ranOut.disconnect;
    if (!there && !chosenByHost) save();
    const restartWaits = host.restartWaits(taskId);
    let resumed: TaskRuntime;
    // Awaited here, not through `.catch`: one more promise would let a lane sweep that joined this
    // open deliver its rows first, without the notice of what the move ended.
    try {
      resumed = await host.resumeTask(taskId, "switch-reopen", {
        model: targetModel,
        accountId: there?.accountId ?? accountId,
        thinkingLevel: deps.effortFor(record, targetModel, targetSlot),
        providerName: deps.providerName(targetModel.provider),
        ...(oneActive ? { fresh: true as const } : {}),
        ...(told ? { after: told } : {}),
        ...(sameModel ? { sameModel: true as const } : {}),
        accepted: save,
      });
    } catch (caught) {
      // A move by itself whose reopen failed for anything but a hold is kept, so the next open
      // is on the new account and the host does not try the same move again at every sync. A
      // card's was asked once and is said to have failed, so it leaves the task as it was.
      const now = options.tasks.get(taskId);
      if (
        !there &&
        !ranOut?.fromOffer &&
        !(caught instanceof ModelWaitError) &&
        now?.status === "active" &&
        now.deviceId === record.deviceId &&
        now.accountId === record.accountId
      )
        save();
      throw caught;
    }
    if (ranOut?.deliver !== false) {
      // A restart alone on the lane starts no turn once its conversation is open.
      if (sameModel && restartWaits()) host.carryOn(resumed);
      else host.deliverPendingToTask(resumed);
    }
    return { ok: true, said: said("crewmateSwitchDone", { task, account: label }) };
  } catch (caught) {
    if (!(caught instanceof ModelWaitError) || !caught.said) throw caught;
    if (!saved) return { ok: false, said: caught.said };
    // The record names the new account, and the lane opens it once the hold ends.
    noteMovedWaits(options.tasks, taskId, caught);
    const move = saidPart("crewmateSwitchDone", { task, account: label });
    return { ok: true, said: said("crewmateSpentMoveSentence", { move, spent: caught.said }) };
  } finally {
    moving.delete(taskId);
    host.broadcastCrewCounts();
    if (crossProviderMove) {
      void deps.moveToProvider(taskId, crossProviderMove);
    }
  }
}

/**
 * Carry out an account switch queued mid-turn once the turn reaches its idle
 * boundary: re-resolves the provider's current active account (never moving
 * onto an account that is no longer active), catches and broadcasts failures,
 * and falls back to `onFallback` when the switch is skipped, refused or fails.
 */
export function runQueuedTaskAccountSwitch(
  options: Pick<
    CrewSupervisorOptions,
    "tasks" | "router" | "machines" | "accounts" | "broadcastEvent"
  >,
  switchAccount: (...move: SwitchMove) => ReturnType<typeof switchTaskAccount>,
  task: TaskRuntime,
  onFallback: () => void,
): boolean {
  const queued = task.turn.takeAccountSwitch();
  if (!queued) return false;
  const taskId = task.id;
  const routedProvider = options.router?.servedChoice(taskId)?.model.provider;
  if (routedProvider && routedProvider !== queued.providerId) {
    onFallback();
    return true;
  }
  const computer = parseAccountKey(queued.fallbackAccountId)?.deviceId ?? null;
  let target: string | undefined;
  if (isOneActiveProvider(queued.providerId)) {
    const active = options.accounts?.activeAccount?.(queued.providerId, computer);
    if (options.accounts?.activeAccount) {
      target = active ? accountKeyOn(computer, active) : undefined;
    } else {
      target = queued.fallbackAccountId;
    }
  } else {
    target = queued.fallbackAccountId;
  }
  const record = options.tasks.get(taskId);
  const there = target ? parseAccountKey(target) : undefined;
  const current = there ? options.machines?.accountOf(there.deviceId, taskId) : record?.accountId;
  if (!target || current === target) {
    onFallback();
    return true;
  }
  const move: SwitchMove = queued.disconnect
    ? [taskId, target, { disconnect: true }]
    : [taskId, target];
  void switchAccount(...move)
    .then((answer) => {
      if (!answer.ok) {
        options.broadcastEvent({
          type: "firstmate_note",
          ...saidLine(answer.said),
          taskId,
        });
        onFallback();
      }
    })
    .catch((error) => {
      const label = record ? `${record.key || record.id} "${record.title}"` : taskId;
      options.broadcastEvent({
        type: "firstmate_note",
        ...saidLine(
          said("crewmateAccountSwitchFailed", { task: label, detail: failureSaid(error) }),
        ),
        taskId,
      });
      onFallback();
    });
  return true;
}
