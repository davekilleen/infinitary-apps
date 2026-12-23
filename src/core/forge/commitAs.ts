import { signInServingProject } from "@shared/forgeAccounts";
import type { CommitIdentity } from "@shared/forges";
import type { ForgeSignInStore, ForgeSignIns } from "./signIns";

/** The Commits as a commit on one host carries, or none for that host's own default. */
export type CommitAsOn = (host: string) => CommitIdentity | null;

/**
 * "Commits as" is each account's own (docs/forge.md, "Several accounts on
 * one host"): on the project's host, the account serving the project names
 * its commits; on any other host, that host's first account does.
 */
export function projectCommitAs(
  signIns: Pick<ForgeSignIns, "keyServing" | "keyOn" | "commitIdentity">,
  project: { host?: { name: string | null } | null; forgeAccount?: string | null } | undefined,
): CommitAsOn {
  return (host) => {
    const key =
      project?.host?.name === host
        ? signIns.keyServing({ host, account: project.forgeAccount })
        : signIns.keyOn(host);
    return key ? signIns.commitIdentity(key) : null;
  };
}

/**
 * Commits as on a computer that runs work, from its own sign-ins and the
 * account its task's working copy was made for. Unlike the home's, it
 * looks for that account on every host, not only the project's.
 */
export function accountCommitAs(
  store: Pick<ForgeSignInStore, "accounts" | "commitIdentity">,
  account: string | undefined,
): CommitAsOn {
  return (host) => {
    const key = signInServingProject({ host, account }, store.accounts(host));
    return key ? store.commitIdentity(key) : null;
  };
}
