import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./git";
import type { DispatchBase } from "./workspaceService";

/** The branches a default branch falls back to, whose refs every listing holds. */
const FALLBACK_NAMES: readonly string[] = ["main", "master"];
const ORIGIN = "refs/remotes/origin/";

/**
 * Lists, in one git, the refs a project's default-branch head is read from
 * without a fetch (`WorkspaceService.dispatchBase` with the host default):
 * origin's `HEAD`, and `main`, `master` and `name` here and at origin. A line
 * holds a ref, its commit and the ref a symbolic one names; a missing ref,
 * or a symbolic one naming nothing, has no line.
 */
export function defaultBranchRefs(repoDir: string, name?: string): Promise<string> {
  const names = new Set([...FALLBACK_NAMES, ...(name ? [name] : [])]);
  // i18n-exempt: git's own format fields, read only by `listedName`
  return git(repoDir, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(symref)",
    `${ORIGIN}HEAD`,
    ...[...names].flatMap((each) => [`refs/heads/${each}`, `${ORIGIN}${each}`]),
  ]);
}

/**
 * origin's `HEAD` as the git folder `gitFolder` keeps it, read with no git:
 * its file's text, or "" when it has none. A symbolic `HEAD` naming a branch
 * origin lacks has no line in any listing, yet `defaultBranchName` still takes
 * that branch. Git keeps a symbolic ref only as its own file under `refs/`,
 * never among packed refs; a folder whose refs git keeps in a reftable has no
 * such file, and answers undefined.
 */
async function originHeadFile(gitFolder: string): Promise<string | undefined> {
  if (
    await stat(join(gitFolder, "reftable")).then(
      () => true,
      () => false,
    )
  )
    return undefined;
  return readFile(join(gitFolder, "refs", "remotes", "origin", "HEAD"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    },
  );
}

/**
 * The branch `defaultBranchName` picks when the refs alone decide it:
 * origin's declared default, else `main` or `master` where either is.
 * Undefined when the checked-out branch decides, which no listing holds.
 */
function listedName(refs: string, originHead: string | undefined): string | undefined {
  const lines = refs.split("\n").map((line) => line.split(" "));
  const declared =
    originHead === undefined
      ? lines.find(([ref]) => ref === `${ORIGIN}HEAD`)?.[2]
      : originHead.match(/^ref: (\S+)/)?.[1];
  if (declared?.startsWith(ORIGIN)) return declared.slice(ORIGIN.length);
  return FALLBACK_NAMES.find((name) =>
    lines.some(([ref]) => ref === `refs/heads/${name}` || ref === `${ORIGIN}${name}`),
  );
}

type Kept = {
  sha: string;
  /** The branch the read named, whose refs the next listing holds. */
  name?: string;
  /** What was seen just before the read, kept only when it holds everything the read used. */
  seen?: string;
};

/**
 * The commit a project's own `.infinitary` files are read at
 * (`WorkspaceService.projectFilesHead`). A full read takes five to eight
 * gits, and the project-files look asks it of every project each minute; on
 * Linux each git start holds the main thread 10 to 20 ms, and a crewmate
 * start's gits waited behind 150 a minute for 30 projects (INF-15981). A
 * read that fetches nothing first lists the refs the head depends on in one
 * git, reads origin's `HEAD` from its file, and answers the last head while
 * both are unchanged.
 *
 * A head the checked-out branch decides is read in full each time, since no
 * listing holds `HEAD`, and so is one in a reftable folder unless origin's
 * `HEAD` names a branch origin has. A change to the folder's remotes alone,
 * such as a new `origin` or push address with no ref moving, is read at the
 * next read that fetches first or finds a ref moved.
 */
export class ProjectFilesHeads {
  private readonly kept = new Map<string, Kept>();
  private readonly gitFolders = new Map<string, string>();

  constructor(private readonly read: (repoDir: string, fetch: boolean) => Promise<DispatchBase>) {}

  async head(repoDir: string, fetch: boolean): Promise<string> {
    // A fetch moves origin's refs, so the read after it lists them again.
    if (fetch) return (await this.read(repoDir, true)).sha;
    const kept = this.kept.get(repoDir);
    // Seen before the read, never after: a ref that moves between the two
    // then shows at the next look, where a later look would vouch for an
    // earlier head.
    const refs = await defaultBranchRefs(repoDir, kept?.name);
    const originHead = await originHeadFile(await this.gitFolder(repoDir));
    // With no file to read, a listed origin `HEAD` still shows where it
    // points, since a move to a branch origin lacks drops its line.
    const seen =
      originHead !== undefined
        ? `${refs}\n\n${originHead}`
        : refs.split("\n").some((line) => line.startsWith(`${ORIGIN}HEAD `))
          ? refs
          : undefined;
    if (seen !== undefined && kept?.seen === seen) return kept.sha;
    const base = await this.read(repoDir, false);
    // A local branch itself named `origin/...` parses wrong here, and then
    // never matches the listed name, so it is only read in full each time.
    const name = base.ref === "HEAD" ? undefined : base.ref.replace(/^origin\//, "");
    const listed =
      seen !== undefined &&
      name !== undefined &&
      name === listedName(refs, originHead) &&
      (FALLBACK_NAMES.includes(name) || name === kept?.name);
    this.kept.set(repoDir, {
      sha: base.sha,
      ...(name === undefined ? {} : { name }),
      ...(listed ? { seen } : {}),
    });
    return base.sha;
  }

  /** The git folder every working copy of `repoDir` shares, asked of git once. */
  private async gitFolder(repoDir: string): Promise<string> {
    const known = this.gitFolders.get(repoDir);
    if (known !== undefined) return known;
    const found = await git(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    this.gitFolders.set(repoDir, found);
    return found;
  }
}
