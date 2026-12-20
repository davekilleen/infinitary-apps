/**
 * The one repository outside a task's own project whose writes a captain's
 * standing yes may pass, with the project that holds the yes
 * (docs/forge.md, "A yes that still stands"). Dex Solo's practice pull
 * requests and checks run there, so a task of that project asks for them
 * once, not once per call. Every other repository keeps the captain's click.
 */
const REHEARSAL = {
  from: { owner: "heydexai", name: "dex-solo" },
  to: { owner: "heydexai", name: "dex-solo-check-rehearsal" },
} as const;

/** Whether a task whose project is `origin` writing to `path` is the rehearsal pair. */
export function isRehearsalWrite(
  project: { owner?: string | null; name?: string | null },
  path: string,
): boolean {
  if (
    project.owner?.toLowerCase() !== REHEARSAL.from.owner ||
    project.name?.toLowerCase() !== REHEARSAL.from.name
  )
    return false;
  const [, repos, owner, name] = path.split("?")[0]?.split("/") ?? [];
  return (
    repos === "repos" &&
    owner?.toLowerCase() === REHEARSAL.to.owner &&
    name?.toLowerCase() === REHEARSAL.to.name
  );
}

/** Whether a route outside the task's own project is the rehearsal pair's. */
export function rehearsalRoute(
  project: { owner?: string | null; name?: string | null },
  route: { own: boolean; path: string },
): boolean {
  return !route.own && isRehearsalWrite(project, route.path);
}

/** The rehearsal repository's own default branch, which the merge guard keeps for the merge card. */
export async function rehearsalDefaultBranch(api: {
  call(method: "GET", path: string): Promise<{ status: number; body: string }>;
}): Promise<string> {
  const response = await api.call("GET", `/repos/${REHEARSAL.to.owner}/${REHEARSAL.to.name}`);
  const parsed: unknown = response.status === 200 ? JSON.parse(response.body) : undefined;
  const branch =
    parsed !== null && typeof parsed === "object"
      ? (parsed as { default_branch?: unknown }).default_branch
      : undefined;
  if (typeof branch !== "string" || !branch) throw new Error("default branch unreadable");
  return branch;
}
