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

/** The repository's API path, for reading its default branch. */
export const REHEARSAL_REPO_PATH = `/repos/${REHEARSAL.to.owner}/${REHEARSAL.to.name}`;
