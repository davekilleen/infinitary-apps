import { said } from "@shared/i18n/said";
import { type PlacementWait, placementSourceHomeWait } from "@shared/placement";
import type { PlacedCopy } from "../placed/placedCopies";
import { LOCAL_MACHINE_ID } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import type { DispatchBase, TaskWorkspace } from "../workspace/workspaceService";
import type { CrewCore } from "./crewCore";
import { sourceCommitHere } from "./sourceCommit";
import { branchFromSource, mergeFromSources, restartWork, sourceComingHome } from "./workShape";

/**
 * The wait a task that branches from another takes when that source has
 * closed with its work still on the computer that ran it (`sourceComingHome`):
 * it names the source and that computer. A part that combines others
 * (`merge_from`) takes it for the first listed part in that state. A review's version or an approved
 * base wins over the source, as at the start, so those never wait for it.
 */
export function sourceHomeWait(core: CrewCore, record: TaskRecord): PlacementWait | undefined {
  const restart = restartWork(core.options.tasks, record);
  if (restart?.ref) return undefined;
  const ref = restart?.task.id ?? record.shape?.branch_from;
  const merging = record.shape?.merge_from ?? [];
  if (!ref && merging.length === 0) return undefined;
  if (core.reviewBuilderOf(record) && record.delivery?.headSha) return undefined;
  if (!restart && core.options.tasks.graph.approvedBase(record)) return undefined;
  const tasks = core.options.tasks;
  let home: ReturnType<typeof sourceComingHome>;
  if (ref) home = sourceComingHome(tasks, ref, record.repoId, record.id);
  else {
    // A part that combines others waits for the first listed part whose work is not home yet.
    const read = mergeFromSources(tasks, merging, record.repoId, record.id);
    home = "coming" in read ? read.coming : undefined;
  }
  if (!home) return undefined;
  const computer = core.options.machines?.nameOf(home.deviceId) ?? home.deviceId;
  return placementSourceHomeWait(home.task.key || home.task.id, computer);
}

/** A start stopped before anything began, for a source whose work is not home yet. */
export class SourceNotHome extends Error {
  constructor(readonly wait: PlacementWait) {
    super(wait.words);
  }
}

/** Throws `SourceNotHome` when the task's source has closed and its work is not home yet. */
export function stopForSourceHome(core: CrewCore, record: TaskRecord): void {
  const wait = sourceHomeWait(core, record);
  if (wait) throw new SourceNotHome(wait);
}

/**
 * A task whose `branch_from` source closed with its work still on another
 * computer goes back in line with a saved wait, never a failure, and the
 * ready sweep starts it once that work is saved home: `PlacedCopies.retire`
 * runs a sweep after its save, and the tick runs one after that. While that
 * computer is out of reach nothing is saved, so it keeps waiting. `before`
 * is the record as it stood before this attempt cleared its wait, which says
 * whether this wait was already said; `stopped` is the wait a start already
 * decided on.
 */
export function heldForSourceHome(
  core: CrewCore,
  taskId: string,
  before: TaskRecord,
  ignoreAsk: boolean,
  stopped?: PlacementWait,
): boolean {
  const wait = stopped ?? sourceHomeWait(core, before);
  if (!wait) return false;
  // A reservation whose preparation never began holds no room for a start
  // that cannot happen yet; one that may have begun is left for the start
  // that reconciles it.
  const placement = before.placement;
  if (placement?.reservation === "pending" && !placement.preparationStarted)
    core.options.tasks.placement.releasePlacement(taskId, placement.snapshot.orderId, "ended");
  core.options.tasks.placement.waitForPlacement(taskId, ignoreAsk, wait);
  core.options.tasks.placement.setPlacementWait(taskId, wait);
  if (before.shape?.placement_wait?.words !== wait.words) {
    core.options.broadcastEvent({
      type: "firstmate_note",
      taskId,
      text: `"${before.title}": ${wait.words}`,
      ...(wait.said
        ? { said: said("placeTaskWait", { title: before.title, wait: wait.said }) }
        : {}),
    });
  }
  core.facts.broadcastCrewCounts();
  return true;
}

/**
 * The commit a branching task's working copy starts at, or undefined when
 * it names none. A task with no project (`repoDir` undefined) branches in
 * the default workspace, where its source's branch and kept ref live.
 */
export async function branchFromBase(
  core: CrewCore,
  record: TaskRecord | undefined,
  repoDir: string | undefined,
  restartRef?: string,
): Promise<{ base?: DispatchBase; fromSource: boolean }> {
  if (!record) return { fromSource: false };
  const repo = async () => repoDir ?? (await core.options.workspace.ensureDefaultRepo());
  // The saved commit already contains any work the original task branched from.
  if (restartRef)
    return {
      base: await core.options.workspace.baseAt(await repo(), restartRef),
      fromSource: false,
    };
  // A part that starts at an earlier part's approval begins on the version
  // the captain approved, before it merges (docs/task-graph.md).
  const approved = core.options.tasks.graph.approvedBase(record);
  if (approved) {
    const base = await core.options.workspace.approvedBaseAt(
      await repo(),
      approved.head,
      approved.branch,
    );
    core.options.tasks.placement.setBuiltOn(record.id, {
      task: approved.task.key || approved.task.id,
      branch: approved.branch,
      head: approved.head,
    });
    return { base, fromSource: false };
  }
  // A part that combines others starts at the branch work goes into once
  // each listed part's work is home; its brief names what to bring in.
  if (record.shape?.merge_from?.length) {
    checkMergeSources(core, record);
    return { fromSource: false };
  }
  const ref = record.shape?.branch_from;
  if (!ref) return { fromSource: false };
  // A source closed with its work still on another computer waits for it, never fails.
  stopForSourceHome(core, record);
  const at = await repo();
  const named = branchFromSource(core.options.tasks, ref, record.repoId, record.id);
  if ("refused" in named) throw new Error(named.refused);
  const source = await sourceCommitHere(
    core.options.tasks,
    (taskId) => core.settling.closing.workspaceRetired(taskId),
    at,
    named,
    record,
  );
  if ("refused" in source) throw new Error(source.refused);
  const base: DispatchBase = source.sha
    ? { sha: source.sha, ref: source.ref, fetch: "none" }
    : await core.options.workspace.baseAt(at, source.ref);
  return { base, fromSource: true };
}

/**
 * Stops the start of a part that combines others (`merge_from`) until
 * each listed part's work is home, waiting for the first that is not
 * (`stopForSourceHome`), and refuses it in words when a listed part is
 * still open or cannot be combined (`mergeFromSources`).
 */
export function checkMergeSources(core: CrewCore, record: TaskRecord): void {
  stopForSourceHome(core, record);
  const read = mergeFromSources(
    core.options.tasks,
    record.shape?.merge_from ?? [],
    record.repoId,
    record.id,
  );
  if ("refused" in read) throw new Error(read.refused);
}

/**
 * The approved commit a placed part starts on, in the working copy its
 * approved base keeps on `machine` (docs/task-graph.md, "A part that
 * starts at approval"), recorded as the part's `built_on`. Undefined when
 * the part has no approved base; refused in words when that base's work
 * is on another computer, where nothing here can reach it.
 */
export function placedApprovedBase(
  core: CrewCore,
  record: TaskRecord,
  machine: string,
): { task: string; headSha: string } | undefined {
  const approved = core.options.tasks.graph.approvedBase(record);
  if (!approved) return undefined;
  const key = approved.task.key || approved.task.id;
  if (approved.task.deviceId !== machine)
    throw new Error(
      `This task starts on ${key}'s approved version, whose working copy is on another computer, so it starts only where ${key} runs: set its Runs on to that computer.`,
    );
  core.options.tasks.placement.setBuiltOn(record.id, {
    task: key,
    branch: approved.branch,
    head: approved.head,
  });
  return { task: approved.task.id, headSha: approved.head };
}

/** Reopening a recorded copy never prepares its original base again. */
export async function retainedStartCopy(
  core: CrewCore,
  record: TaskRecord,
  machine: string,
): Promise<{ local: TaskWorkspace } | { elsewhere: PlacedCopy }> {
  if ((record.deviceId ?? LOCAL_MACHINE_ID) === machine && record.branch) {
    if (machine === LOCAL_MACHINE_ID) {
      const local = await core.options.workspace.workspaceAt(record.id);
      if (local?.cwd === record.worktreeDir && local.branch === record.branch) return { local };
    } else {
      const elsewhere = await core.options.machines?.retainedCopy?.(
        machine,
        record.id,
        record.branch,
      );
      if (elsewhere) return { elsewhere };
    }
  }
  // i18n-exempt: a start failure served to the first mate to word for its task.
  throw new Error(
    "The working copy saved for this start could not be found on its computer. Nothing was replaced.",
  );
}
