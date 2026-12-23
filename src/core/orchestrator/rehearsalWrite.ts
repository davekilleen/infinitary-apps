import { forgeOf } from "@shared/forge";
import { englishOf, type SaidPart, saidPart } from "@shared/i18n/said";
import type { ForgeWriteAsk } from "@shared/writeAsk";
import { type ApiRoute, type Forge, type ForgeApi, ForgeError } from "../forge";
import { apiDialectAt } from "../forge/api";
import { guardApiWrite } from "../forge/apiWriteGuard";
import type { TaskService } from "../tasks/taskService";
import type { RepoRegistry } from "../workspace/repoRegistry";
import { rehearsalDefaultBranch, rehearsalRoute } from "../yeses/rehearsalRepo";
import { guardConnection, type KeptWriteHand } from "./keptWriteThrough";
import { routeWorkingBranches } from "./protectedBranches";

/**
 * A write from a task's own project to the rehearsal repository its
 * settings name (docs/forge.md, "A write that asks"): which project and
 * destination a named yes was judged on, and the checks the gateway makes
 * on that pair before it sends.
 */
export type RehearsalSource = { repoId: string; origin: string; destination: string };

type Host = {
  repos: Pick<RepoRegistry, "get" | "list">;
  tasks: Pick<TaskService, "get" | "listLive">;
};
/** Who answers for the connection whose sign-in sends the write, such as while it is paused. */
type Connection = { hand: KeptWriteHand | undefined; signIn: string };
type Sending = { api: ForgeApi; forge: Forge; via: ForgeWriteAsk["via"]; integration?: true };

/** The pair this write goes out on as the settings stand now, or none. */
export function rehearsalSource(
  { tasks, repos }: Host,
  taskId: string,
  target: Sending,
  route: ApiRoute,
): RehearsalSource | undefined {
  if (target.via !== "project" || target.integration) return undefined;
  const repoId = tasks.get(taskId)?.repoId;
  const repo = repoId ? repos.get(repoId) : undefined;
  if (!repo?.origin) return undefined;
  const destination = rehearsalRoute(
    forgeOf(repo.origin),
    target.forge,
    repo.rehearsalRepository ?? undefined,
    route,
  );
  return destination ? { repoId: repo.id, origin: repo.origin, destination } : undefined;
}

/** The pairing changed between the yes and the send; the timeline words it in the reader's language. */
class RehearsalChanged extends ForgeError {
  readonly refusalFact: SaidPart;
  constructor() {
    const fact = saidPart("settingsProjectsRehearsalWriteChanged");
    super("refused", englishOf(fact));
    this.refusalFact = fact;
  }
}

export function refusalFactOf(caught: unknown): { refusalFact?: SaidPart } {
  return caught instanceof RehearsalChanged ? { refusalFact: caught.refusalFact } : {};
}

/**
 * Merges and default-branch moves keep the merge card, asked or not, on the
 * task's own project, through the github.com sign-in and on its rehearsal
 * repository, whose own default branch is the one protected there.
 */
export async function guardProjectWrite(
  { tasks, repos }: Host,
  target: Sending,
  route: ApiRoute,
  body: unknown,
  rehearsal: RehearsalSource | undefined,
): Promise<void> {
  const { api, forge } = target;
  const kind = apiDialectAt(forge.kind, forge.host);
  if (!kind || (!route.own && target.via !== "account" && !rehearsal)) return;
  await guardApiWrite(
    kind,
    route,
    body,
    () => (rehearsal ? rehearsalDefaultBranch(api, rehearsal.destination) : forge.defaultBranch()),
    routeWorkingBranches(repos, route.path, tasks),
  );
}

/**
 * The checks on a taken write before it is sent, given the pair its yes was
 * judged on (`held`). `samePair` refuses once that pair is no longer the one
 * in the settings, and is asked again right before the send, because the
 * checks between wait on the host. A write that names a yes for another
 * project and holds no pair was judged on one that is gone.
 */
export function takenWrite(
  host: Host,
  taskId: string,
  target: Sending,
  route: ApiRoute,
  ask: Pick<ForgeWriteAsk, "yes" | "body">,
  held: RehearsalSource | undefined,
): { samePair: () => void; guard: (body: unknown, connection: Connection) => Promise<void> } {
  const current = () => rehearsalSource(host, taskId, target, route);
  const samePair = () => {
    const now = current();
    const same = held
      ? now?.repoId === held.repoId &&
        now.origin === held.origin &&
        now.destination === held.destination
      : !(ask.yes && target.via === "project" && !route.own);
    if (!same) throw new RehearsalChanged();
  };
  return {
    samePair,
    guard: async (body, connection) => {
      samePair();
      await guardProjectWrite(host, target, route, body, current());
      if (held) await guardConnection(connection.hand, taskId, connection.signIn, route, ask);
    },
  };
}
