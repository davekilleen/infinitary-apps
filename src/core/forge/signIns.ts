import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type ForgeKind,
  hostOfAddress,
  isPublicForgeHost,
  type KnownForgeHost,
  kindByName,
} from "@shared/forge";
import {
  firstAccountOn,
  type HeldAccount,
  hostOfSignInKey,
  isFirstSignInKey,
  type ProjectAccount,
  signInServingProject,
} from "@shared/forgeAccounts";
import {
  type CommitIdentity,
  type ForgeBrowserSignIn,
  type ForgeCliSignInResult,
  type ForgeKeySignIn,
  type ForgeKeySignInResult,
  type ForgeServerView,
  type ForgeSignInFlow,
  type ForgeSignInState,
  type ForgeStartProblem,
  type ForgesView,
  isForgeHostName,
} from "@shared/forges";
import * as m from "@shared/i18n/messages.generated";
import { forgeGitHosts, forgeKnownHosts } from "./forgeHostsOnFile";
import { GITHUB_CLI_KEPT_MS, type GitHubCli, type GitHubCliToken } from "./githubCli";
import {
  beforeSignOut,
  bySignInOrder,
  heldAccounts,
  placeNewSignIn,
  type SignInAccountReach,
  signedInWith,
} from "./signInAccounts";
import {
  answerOf,
  intoOf,
  isoOf,
  KEY,
  keptName,
  keptReading,
  keptReason,
  lifetimeOf,
  messageOf,
  type Renewal,
  renewalNote,
  serverOf,
  whoAmI,
} from "./signInReadings";
import {
  commitIdentityRevision,
  type ForgeSignInRecord,
  type ForgeSignInStore,
  keptKey,
  keptOf,
  RENEW_LEAD_MS,
  renews,
  sameLasting,
} from "./signInStore";
import {
  type ForgeSignInValues,
  type KeptAnswer,
  type KeptSignIn,
  leavingValues,
} from "./signInValues";

export { forgeFiledHosts, forgeGitHosts, forgeKnownHosts } from "./forgeHostsOnFile";
export {
  commitIdentityRevision,
  FORGETTING_FILE,
  type ForgeSignInRecord,
  ForgeSignInStore,
  forgeSignInKey,
  HEALTH_LOG,
  HEALTH_LOG_MAX_BYTES,
  RENEW_LEAD_MS,
  SIGN_IN_FILE,
} from "./signInStore";

/**
 * The app's own sign-ins where projects live (git integration PR 1.2,
 * `docs/forge.md`): a sibling of the account vault, never a row in the
 * provider catalog and never visible to routing. One sign-in per account,
 * under its key (`@shared/forgeAccounts`): the host's own name for its
 * first account, `<host>+<id>` for each further one (docs/forge.md,
 * "Several accounts on one host"):
 *
 *   userData/forges/<key>/             0700
 *       sign-in.json                   0600 { scopes, login, createdAt, id?, user?,
 *                                             secret? | sealed?, renews?,
 *                                             expiresAt?, refreshExpiresAt?,
 *                                             kind?, gitUser?, way?, program?,
 *                                             generation?, attributionGeneration?,
 *                                             token?, refreshToken? }
 *       commit-identity.json          0600 optional { generation, identity }
 *   userData/forges/health.log         0600 one dated line per change of health
 *   userData/forges/forgetting.json    0600 entries a sign-out could not forget yet
 *
 * Where a computer keeps its sign-ins (`ForgeSignInValues`, docs/forge.md,
 * "Where a sign-in is kept"), the file holds no token: the lasting value -
 * the refresh token of a sign-in that renews, else the token - is a hidden
 * Secrets entry the file names by reference (`secret`), at the home, or a
 * seal under this computer's own native custody (`sealed`), on a computer
 * that runs work, and a renewed access token lives only in this service's
 * memory. A file with `token` holds its values itself: one an earlier
 * version wrote, one kept where no custody could take it, or one whose move
 * is under way. Each moves once (`move`): a reference is written first, then
 * the value goes into Secrets, then the token fields leave the file, so an
 * interrupted move repeats onto the same entry; a move that cannot finish
 * leaves the file as it was and is tried again on the next tick. A sign-in
 * that renews renews once right after its move, so the values the file held
 * stop working.
 *
 * One reader only: this file, for the forge's requests, the health read
 * and the app's git endpoint (`gitEndpoint/`), which adds the sign-in to
 * git's requests in the app's own process. The sign-in never rides
 * an environment variable, an argument, a log line, a timeline event or a
 * card. Signing out deletes the host's directory and forgets its entry; GitHub offers an OAuth
 * App with no secret no way to revoke a sign-in from the app, so the
 * person revokes it on GitHub's own page if they want it gone there too.
 *
 * Health follows the five-rule contract (`src/core/accounts/credentialHealth.ts`)
 * on the supervisor's tick: the host's answer to "who is this" is `ok`; its
 * refusal is `needs_reauth` only on proof - a sign-in with nothing to renew
 * it, a refused renewal, or a refusal that survived a real renewal; an
 * unreachable or rate-limited host is `unavailable` and retried; a store
 * the app cannot read is `unknown`.
 *
 * A short-lived sign-in (GitHub gives every OAuth App registered since
 * 2026-08-14 eight-hour sign-ins by default, `providers/github/oauth.ts`)
 * keeps its refresh token and renews itself: ahead of its end on the tick
 * and before a forge request, and once when the host refuses it. A refresh
 * token works once, so renewals run one at a time per host. The owner's
 * first sign-in died eight hours in because the app kept only the access
 * token (`docs/forge.md`).
 * Nothing here is ever required: with no sign-in there is nothing to check
 * and nothing to say.
 *
 * A key host - GitHub Enterprise, gitlab.com or a self-hosted GitLab
 * (`docs/forge.md`, "Hosts on your own server"), or bitbucket.org with an
 * Atlassian API token ("Bitbucket sign-in and projects") -
 * keeps its sign-in in the same file under its own name, with the kind of
 * host it is and the user name git gives it, read by the same two readers.
 * Without an application registered there, the person makes a key on the
 * host's own page and Settings hands it here
 * once (`signInWithKey`): the host is asked who the key is before it is
 * kept, and that same read is its health. The hosts this service knows
 * (`knownHosts`) are the public key hosts, the ones with a sign-in on file,
 * and the ones the
 * person's projects live on (`projectHosts`), each with its kind; a kind
 * of server plugs in as one more `ForgeServer`. GitLab also offers browser
 * sign-in with a public Application ID registered on that host, kept with
 * the sign-in so the same renewal owner can refresh it after a restart.
 *
 * A GitHub host may instead sign in through GitHub CLI (`docs/forge.md`,
 * "GitHub CLI's sign-in"), for a person whose organization blocks
 * third-party OAuth apps such as the app's: the file then names the way
 * (`cli`) and the program's path and holds no token. `token` asks that
 * program at the moment a sign-in is needed, keeps its answer a minute and
 * drops it on a refusal; the git helper asks it the same way. GitHub CLI
 * refreshes its own token, so nothing here renews it, and only the person
 * signs GitHub CLI in again. Everything above `token` stays as it is.
 *
 * Every change of health, every completed sign-in and every sign-out is one
 * dated line in `health.log` (and the console): the states and what the
 * host answered - its HTTP status, or why it could not be asked - and never
 * the sign-in. So are the app's start and quit, once anyone has signed in
 * here: whether a sign-in is on file and since when. A packaged app's
 * console reaches no file, and a clean 401 once left no trace of when the
 * host began refusing (the owner's first sign-in, revoked on GitHub while
 * the app was closed; `docs/forge.md`).
 */

/** What a host answers when asked who a sign-in is; `status` is its HTTP status, where it answered. */
export type ForgeWhoAmI =
  | {
      state: "ok";
      login: string;
      status?: number;
      scopes?: string[];
      /** The user name git gives this sign-in, where the host names one per person (Bitbucket Data Center). */
      gitUser?: string;
      /** The host's permanent number for the account, which a renamed login keeps. */
      user?: string;
    }
  | { state: "rejected"; status?: number }
  | { state: "unavailable"; reason: string; status?: number };

export type ForgeDeviceCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInS: number;
  intervalS: number;
};

/** A sign-in as the host hands it over; a short-lived one carries its lifetime and refresh token. */
export type ForgeIssued = {
  token: string;
  scopes: string[];
  refreshToken?: string;
  expiresInS?: number;
  refreshExpiresInS?: number;
};

export type ForgeDeviceResult =
  | ({ outcome: "signed-in" } & ForgeIssued)
  | { outcome: "expired" }
  | { outcome: "denied" }
  | { outcome: "cancelled" };

/**
 * One host's sign-in, as this service asks it (`providers/github/oauth.ts`):
 * a code the person enters on the host's page (`start`, `wait`), or, for a
 * host on the person's own server, a key the person makes there (`server`).
 */
export type ForgeSignInProvider = {
  host: string;
  name: string;
  /** A host on the person's own server: its kind and offered methods. */
  server?: ForgeServerView;
  applicationId?: string;
  start?: (signal?: AbortSignal) => Promise<ForgeDeviceCode>;
  wait?: (code: ForgeDeviceCode, signal: AbortSignal) => Promise<ForgeDeviceResult>;
  whoAmI: (token: string) => Promise<ForgeWhoAmI>;
  /** Renew a short-lived sign-in with its refresh token; a host without them has none. */
  renew?: (refreshToken: string) => Promise<ForgeRenewal>;
};

/**
 * A browser sign-in the host would not start, with the reason its answer
 * gave. The message names the status and OAuth error code only, never the
 * Application ID or the host's own text.
 */
export class ForgeStartError extends Error {
  constructor(
    readonly problem: ForgeStartProblem,
    detail: string,
  ) {
    super(`${problem}: ${detail}`);
    this.name = "ForgeStartError";
  }
}

/** The host's answer to a renewal: a new pair, a refusal (the proof), or no answer. */
export type ForgeRenewal =
  | ({ outcome: "renewed" } & ForgeIssued)
  | { outcome: "refused"; reason: string }
  | { outcome: "unavailable"; reason: string };

/** A change of one sign-in's health, for its card and feed line. */
export type ForgeHealthChange = {
  host: string;
  /** The sign-in's key (`@shared/forgeAccounts`); absent, the host's first account. */
  key?: string;
  /** Who the host last said the account is; absent or null where it never answered. */
  login?: string | null;
  name: string;
  from: ForgeSignInState | "none";
  to: ForgeSignInState | "none";
};

type Health = { state: ForgeSignInState; login: string | null };

/**
 * How one sign-in that showed its code ended, for whoever started it: a
 * computer that runs work telling its home (`src/core/helper/forges.ts`).
 * `denied` is the person saying no on the host's page; `cancelled` is a
 * Cancel, a sign-out, or a newer sign-in taking the screen.
 */
export type ForgeSignInEnding = "signed-in" | "expired" | "denied" | "cancelled" | "failed";

type Flight = {
  flow: ForgeSignInFlow;
  abort: AbortController;
  onEnd?: ((ending: ForgeSignInEnding) => void) | undefined;
  /** The sign-in this one was asked to make again, by its key (`placeNewSignIn`). */
  wanted?: string | undefined;
};

/**
 * A kind of host the person runs on their own server, which signs in with
 * a key made there (`providers/github/oauth.ts` `createGitHubServer`): what
 * it is called, the user name git gives it, and one host's sign-in.
 */
export type ForgeServer = ForgeServerView & {
  kind: ForgeKind;
  gitUser: string;
  /** Public hosts of this kind that also sign in with a key, rather than a device code. */
  hosts?: readonly string[];
  /** The keys this kind issues, when they hold more than `KEY` allows (an Atlassian token's `=`). */
  keyPattern?: RegExp;
  signIn: (host: string, applicationId?: string) => ForgeSignInProvider;
};

export type ForgeSignInsOptions = {
  store: ForgeSignInStore;
  /** The hosts that offer a sign-in whatever the person has: github.com's code. */
  providers: ForgeSignInProvider[];
  /** The kinds of server a host can be added as by its address and a key: GitHub Enterprise. */
  servers?: ForgeServer[];
  /** The hosts on the person's own server their projects live on, with each one's kind. */
  projectHosts?: () => readonly KnownForgeHost[];
  /** A key sign-in was kept: that host's projects are its kind's projects now. */
  onSignedIn?: (known: KnownForgeHost) => void;
  /**
   * A further account on a host is about to be kept: each project there that
   * records no account is given `account`, the one it used until now.
   */
  onAccountAdded?: (host: string, account: string) => void;
  /** A sign-in is about to go while another stays: its projects there are given `account`. */
  onAccountRemoved?: (host: string, account: string) => void;
  /** Whether a project on the host records no account, so its serving account must be known. */
  recordsNoAccount?: (host: string) => boolean;
  /** How many of the person's projects a sign-in serves, by its key, for the row's words. */
  projectsOn: (key: string) => number;
  /** The whole view, after every change. */
  push: (view: ForgesView) => void;
  onHealthChange?: (change: ForgeHealthChange) => void;
  /**
   * A sign-in that was already ok has a new token - renewed by itself, or
   * replaced by the person's new sign-in - so work a refusal held for it
   * can go again; health stays ok, so no health change says so.
   */
  onRenewed?: (host: string) => void;
  /** The person's own GitHub CLI, which a GitHub host may sign in through. */
  cli?: GitHubCli;
  /**
   * Where this computer keeps its sign-ins' lasting values; absent, or until
   * `keepValuesIn` names one, each file keeps its own, as before.
   */
  values?: ForgeSignInValues;
  log?: (message: string) => void;
  now?: () => number;
};

/** A token in memory only, for the kept value it came from (`keptKey`). */
type Held = { from: string; token: string; expiresAt?: number };

export class ForgeSignIns {
  private readonly health = new Map<string, Health>();
  private flight: Flight | undefined;
  private starting: { host: string; abort: AbortController } | undefined;
  private ended: ForgesView["ended"] = null;
  private readonly checking = new Map<string, Promise<void>>();
  private readonly renewing = new Map<string, Promise<Renewal>>();
  private readonly onServers = new Map<string, ForgeSignInProvider>();
  /** GitHub CLI's last answer per host, kept a minute; one ask at a time per host. */
  private readonly cliTokens = new Map<string, { token: string; at: number }>();
  private readonly cliAsking = new Map<string, Promise<GitHubCliToken>>();
  /** Each kept sign-in's token, in memory only: a renewal's, or a token read once from its custody. */
  private readonly held = new Map<string, Held>();
  /** Kept values this computer answered it can never open, by `keptKey`: those sign-ins need making again. */
  private readonly unopenable = new Set<string>();
  private readonly reading = new Map<string, Promise<KeptAnswer<string>>>();
  private readonly moving = new Map<string, Promise<void>>();
  private forgettingLeft: Promise<void> | undefined;
  /** Kept sign-ins whose renewal found the host or the store unable to answer, until the next tick. */
  private readonly renewPaused = new Set<string>();
  private values: ForgeSignInValues | undefined;

  constructor(private readonly options: ForgeSignInsOptions) {
    this.values = options.values;
    for (const host of this.signedInHosts()) {
      const record = options.store.read(host);
      this.health.set(host, {
        state: "unknown",
        login: record && record !== "unreadable" ? record.login : null,
      });
    }
    // The view's GitHub CLI line follows a program installed or removed while the app runs.
    options.cli?.onFound?.(() => this.pushView());
  }

  commitIdentity(host: string): CommitIdentity | null {
    return this.options.store.commitIdentity(host);
  }

  setCommitIdentity(key: string, identity: CommitIdentity | null, expected: string): void {
    const host = hostOfSignInKey(key);
    const kind = kindByName(host) ?? this.knownHosts().find((item) => item.host === host)?.kind;
    if ((kind !== "github" && kind !== "gitlab") || !this.isSignedIn(key))
      throw new Error(`No GitHub or GitLab connection for ${host}.`);
    this.options.store.setCommitIdentity(key, identity, expected);
    this.pushView();
  }

  private identityView(host: string, record: ForgeSignInRecord) {
    try {
      return this.options.store.commitIdentity(host, record);
    } catch {
      return "unreadable" as const;
    }
  }

  view(): ForgesView {
    const signIns = this.signedInHosts().map((key) => {
      const host = hostOfSignInKey(key);
      const record = this.options.store.read(key);
      const health = this.health.get(key);
      return {
        host,
        key,
        ...(record && record !== "unreadable" && record.user ? { user: record.user } : {}),
        name: this.provider(key)?.name ?? host,
        login: health?.login ?? (record && record !== "unreadable" ? record.login : null),
        state: record === "unreadable" ? ("unknown" as const) : (health?.state ?? "unknown"),
        ...(record &&
        record !== "unreadable" &&
        ["github", "gitlab"].includes(record.kind ?? kindByName(host) ?? "github")
          ? {
              commitIdentity: this.identityView(key, record),
              identityRevision: commitIdentityRevision(record),
            }
          : {}),
        projects: this.options.projectsOn(key),
        since: record && record !== "unreadable" ? record.createdAt : 0,
        ...(record && record !== "unreadable" && record.applicationId
          ? { applicationId: record.applicationId }
          : {}),
        ...serverOf(this.provider(key)),
        ...(record && record !== "unreadable" && record.way ? { way: record.way } : {}),
      };
    });
    signIns.sort(bySignInOrder);
    return {
      signIns,
      hosts: [
        ...this.options.providers.map((provider) => ({
          host: provider.host,
          name: provider.name,
        })),
        ...this.knownHosts().flatMap(({ host }) => {
          const provider = this.provider(host);
          return provider ? [{ host, name: provider.name, ...serverOf(provider) }] : [];
        }),
      ],
      servers: (this.options.servers ?? []).map(({ kind, name, browser }) => ({
        kind,
        name,
        ...(browser ? { browser } : {}),
      })),
      flow: this.flight?.flow ?? null,
      ended: this.ended,
      ...(this.options.cli?.find() ? { githubCli: true } : {}),
    };
  }

  nameOf(key: string): string | undefined {
    return this.provider(key)?.name;
  }

  /**
   * Every sign-in on file, readable or not, as the project rule reads them
   * (`@shared/forgeAccounts`); an unreadable one names no account.
   */
  accounts(host?: string): HeldAccount[] {
    return heldAccounts(this.reach(), host);
  }

  /** What the account rules in `signInAccounts` read and call. */
  private reach(): SignInAccountReach {
    return {
      options: this.options,
      keys: () => this.signedInHosts(),
      usable: (key) => this.usable(key),
      checkHost: (key) => this.checkHost(key),
      nameOf: (key) => this.nameOf(key),
    };
  }

  /**
   * The one sign-in that serves a project's requests, by its key, or none:
   * the account the project records alone, never another account on its
   * host (`signInServingProject`).
   */
  keyServing(project: ProjectAccount): string | undefined {
    return signInServingProject(project, this.accounts(project.host));
  }

  /** The sign-in work with no project uses on a host (`firstAccountOn`). */
  keyOn(host: string): string | undefined {
    return firstAccountOn(host, this.accounts(host));
  }

  /** The sign-in on a host holding the account with this permanent number. */
  keyOfUser(host: string, user: string): string | undefined {
    return this.accounts(host).find((account) => account.user === user)?.key;
  }

  /** The login of the account with this number on a host, signed in or signed out here. */
  loginOfUser(host: string, user: string): string | undefined {
    return this.options.store.loginOfUser(host, user);
  }

  /** The permanent number of the account a sign-in holds, where the host named one. */
  userOf(key: string): string | undefined {
    return this.usable(key)?.user;
  }

  /**
   * The hosts on the person's own server this service knows, each with its
   * kind: every one with a key sign-in on file, and every one the person's
   * projects live on. A project's address on one of them is that kind's
   * project (`forgeOf`'s `known`), and a kind of server the app does not
   * offer here is not known.
   */
  knownHosts(): KnownForgeHost[] {
    return forgeKnownHosts(this.options);
  }

  /**
   * The hosts git answers with the app's sign-in alone, every other
   * helper set aside (`hostEnv`): each host that offers the code, whatever
   * the person has, and each host on the person's own server with a sign-in
   * on file. One the app holds no sign-in for keeps the person's own
   * helpers, as it did before the app knew it.
   */
  gitHosts(): string[] {
    return forgeGitHosts(this.options, { servers: true });
  }

  /**
   * Whether a sign-in is on file (whatever its health): the one a key names
   * (`@shared/forgeAccounts`), or for a host, any account there.
   */
  isSignedIn(target: string): boolean {
    return signedInWith(this.reach(), target);
  }

  /** Whether a host's sign-in file is here, readable or not, without reading its token. */
  present(host: string): boolean {
    return this.options.store.present(host);
  }

  /** The hosts with a sign-in file here, without reading one; null where that cannot be told. */
  presentHosts(): string[] | null {
    return this.options.store.presentHosts();
  }

  /** Who the host last said the person is. */
  loginOf(host: string): string | null {
    return this.health.get(host)?.login ?? null;
  }

  stateOf(host: string): ForgeSignInState | undefined {
    return this.health.get(host)?.state;
  }

  /**
   * The app's sign-in for a host as one typed fact (git integration PR
   * 1.3, the Firstmate's context): undefined where the host offers no
   * sign-in here, null where it offers one and none is on file, else who
   * the host last said the person is and the sign-in's health. An
   * unreadable file is a sign-in in `unknown` health, never absent.
   */
  signInOn(
    host: string,
  ): { name: string; login: string | null; state: ForgeSignInState } | null | undefined {
    const name = this.nameOf(host);
    if (!name) return undefined;
    const record = this.options.store.read(host);
    if (record === undefined) return null;
    const health = this.health.get(host);
    return {
      name,
      login: health?.login ?? (record === "unreadable" ? null : record.login),
      state: record === "unreadable" ? "unknown" : (health?.state ?? "unknown"),
    };
  }

  /**
   * The sign-in a forge sends with a request: a file's token read at call
   * time, or a kept sign-in's token held in memory since its last read or
   * renewal; a short-lived one about to run out is renewed first.
   */
  async token(host: string): Promise<string | undefined> {
    const record = this.usable(host);
    if (record?.way === "cli") {
      const asked = await this.askCli(host, record, false);
      return "token" in asked ? asked.token : undefined;
    }
    if (!record) return undefined;
    if (this.expiring(host, record)) await this.renew(host, record);
    const current = this.usable(host);
    if (!current) return undefined;
    const got = await this.accessOf(host, current);
    return "value" in got ? got.value : undefined;
  }

  /**
   * Where this computer keeps its sign-ins from now on: the home's Secrets
   * once they open after the forges started. A file still holding its token
   * moves on the next `move`.
   */
  keepValuesIn(values: ForgeSignInValues): void {
    this.values = values;
  }

  /**
   * Moves each sign-in whose file still holds its token into this
   * computer's custody, and forgets the entries a sign-out could not; never
   * rejects. The app's start and each health tick ask it.
   */
  async move(): Promise<void> {
    if (!this.values) return;
    await this.forgetLeft();
    await Promise.all(this.signedInHosts().map((host) => this.moveHost(host)));
  }

  /**
   * Before a first mate moves away from this computer (docs/forge.md,
   * "Where a sign-in is kept"): each sign-in kept in Secrets is sealed into
   * its file under `sealed`, this computer's own sealing key its work half
   * opens after the move, and its entry is forgotten, so the record carries
   * none to the new home. A sign-in whose value cannot be read or sealed now
   * stays as it was. From here on this run seals what it renews and takes
   * no seal back into Secrets; a move that fails starts the app again, and
   * that start's move takes them back. Never rejects.
   */
  async sealForLeaving(sealed: ForgeSignInValues): Promise<void> {
    const home = this.values;
    if (home?.kind !== "secret" || sealed.kind !== "sealed") return;
    // Entries a sign-out could not forget would otherwise cross with the record too.
    await this.forgetLeft();
    this.values = leavingValues(home, sealed);
    await Promise.all(this.signedInHosts().map((host) => this.sealHost(host, home, sealed)));
  }

  /** One host's seal, after any move or seal of it already running; renewals asked meanwhile wait for it. */
  private sealHost(host: string, home: ForgeSignInValues, sealed: ForgeSignInValues) {
    const before = this.moving.get(host) ?? Promise.resolve();
    const seal: Promise<void> = before
      .then(() => this.runSeal(host, home, sealed))
      .catch((caught) =>
        // i18n-exempt: a line for the console log, never shown to a person
        this.log(`could not seal the sign-in for ${host}: ${messageOf(caught)}`),
      )
      .finally(() => {
        if (this.moving.get(host) === seal) this.moving.delete(host);
      });
    this.moving.set(host, seal);
    return seal;
  }

  private async runSeal(host: string, home: ForgeSignInValues, sealed: ForgeSignInValues) {
    // A renewal already running keeps its new value in the entry before it is read.
    await this.renewing.get(host);
    const record = this.usable(host);
    const kept = record ? keptOf(record) : undefined;
    if (!record || !kept || !("secret" in kept)) return;
    const name = this.provider(host)?.name ?? host;
    const opened = await home
      .use({ host, name, kept, use: "read", work: async (value) => value })
      .catch((): KeptAnswer<string> => ({ problem: "unavailable" }));
    const stored =
      "value" in opened
        ? await sealed.keep(opened.value, this.labelOf(host, record)).catch(() => undefined)
        : undefined;
    if (!stored) {
      // i18n-exempt: a line of the health log, never shown to a person
      const why = "value" in opened ? "no sealing key here" : keptReason(opened.problem);
      // i18n-exempt: a line of the health log, never shown to a person
      this.write(`${isoOf(this.now())} ${host} sign-in not sealed: ${why}`);
      return;
    }
    const now = this.usable(host);
    if (!now || !sameLasting(now, record)) return;
    // The seal is written while the file still names the entry, so a start here after a cut
    // before the forget takes the seal back under the same reference, not a second entry.
    const both: ForgeSignInRecord = { ...now, ...stored };
    this.options.store.write(host, both);
    const held = this.heldFor(host, record);
    if (held) this.held.set(host, { ...held, from: keptKey(both) });
    const forgotten = await home.forget(kept).catch(() => false);
    // One Secrets cannot forget now goes with the record; the home forgets it at its next start here.
    if (!forgotten) this.writeForgetting([...this.options.store.forgetting(), kept]);
    const { secret: _left, ...next } = both;
    this.options.store.write(host, next);
    // i18n-exempt: a line of the health log, never shown to a person
    this.write(
      `${isoOf(this.now())} ${host} sign-in sealed for this computer's work${forgotten ? "" : "; its Secrets entry could not be forgotten"}`,
    );
  }

  /**
   * The sign-in git sends to a host, for the app's git endpoint alone
   * (`gitEndpoint/`): the user name the host's git takes - the sign-in's
   * `gitUser`, else GitHub's `x-access-token` - and the token, read as
   * `token` reads it. Never handed to a child.
   */
  async gitSignIn(host: string): Promise<{ user: string; token: string } | undefined> {
    const token = await this.token(host);
    if (!token) return undefined;
    return { user: this.usable(host)?.gitUser ?? "x-access-token", token };
  }

  /** The hosts git reaches through the endpoint: each of `gitHosts` with a readable sign-in here. */
  routedGitHosts(hosts: readonly string[] = this.gitHosts()): string[] {
    return hosts.filter((host) =>
      this.accounts(host).some((account) => this.usable(account.key) !== undefined),
    );
  }

  /** A refusal or failure of the git endpoint, in the health log; it never holds the sign-in. */
  noteGit(line: string): void {
    this.write(`${isoOf(this.now())} ${line}`);
  }

  /**
   * Start the device flow for a host: a code to enter on the host's page.
   * A flow already in flight is ended first, so there is only ever one
   * code on screen. Resolves once the code is known; the person's answer
   * arrives later as a push, and once to `onEnd` when it is given. A flow
   * that could not start throws and calls nothing.
   */
  async signIn(
    target: string,
    options: { onEnd?: (ending: ForgeSignInEnding) => void } = {},
  ): Promise<ForgeSignInFlow> {
    // A key asks to make that account's sign-in again; the account the person approves decides.
    const host = hostOfSignInKey(target);
    const wanted = target === host ? undefined : target;
    const provider = this.provider(host);
    if (!provider) throw new Error(`${host} offers no sign-in`);
    const { start, wait } = provider;
    if (!start || !wait) throw new Error(`${host} signs in with a key made there, not a code`);
    this.cancel();
    this.ended = null;
    const abort = new AbortController();
    const starting = { host, abort };
    this.starting = starting;
    let code: ForgeDeviceCode;
    try {
      code = await start(abort.signal);
    } catch (caught) {
      if (this.starting !== starting) throw new Error("Sign-in cancelled");
      this.starting = undefined;
      this.ended = {
        host,
        end: "failed",
        ...(caught instanceof ForgeStartError ? { problem: caught.problem } : {}),
      };
      this.log(`sign-in to ${host} could not start: ${messageOf(caught)}`);
      this.pushView();
      throw caught;
    }
    if (this.starting !== starting) throw new Error("Sign-in cancelled");
    this.starting = undefined;
    const flow: ForgeSignInFlow = {
      host,
      userCode: code.userCode,
      verificationUri: code.verificationUri,
      expiresAt: this.now() + code.expiresInS * 1000,
    };
    const flight: Flight = { flow, abort, onEnd: options.onEnd, wanted };
    this.flight = flight;
    this.pushView();
    void this.finish(provider, wait, code, flight);
    return flow;
  }

  /** Start the existing code flow using a public application registered on this host. */
  async signInWithBrowser(
    input: ForgeBrowserSignIn,
    options: { onEnd?: (ending: ForgeSignInEnding) => void } = {},
  ): Promise<ForgeSignInFlow> {
    const host = hostOfAddress(input.address);
    const server = this.serverFor(input.kind);
    if (
      !host ||
      !isForgeHostName(host) ||
      !server?.browser ||
      this.options.providers.some((provider) => provider.host === host) ||
      (isPublicForgeHost(host) && !server.hosts?.includes(host)) ||
      (kindByName(host) !== undefined && kindByName(host) !== server.kind) ||
      !/^[A-Za-z0-9_-]{20,256}$/.test(input.applicationId.trim())
    )
      throw new Error("Check the server address and Application ID");
    this.onServers.set(host, server.signIn(host, input.applicationId.trim()));
    return this.signIn(host, options);
  }

  /**
   * Sign in to a host on the person's own server with a key they made
   * there; `kind` is the kind of server they chose. The address may be the
   * host's name, a page on it, or a project's address there. The host is
   * asked who the key is first, and only a key it answers for is kept:
   * refused, unreachable, or an address that does not answer as that kind
   * of server does, the answer says which and nothing is written. The key
   * is never logged, and never handed back.
   */
  async signInWithKey(input: ForgeKeySignIn): Promise<ForgeKeySignInResult> {
    const host = hostOfAddress(input.address);
    if (!host || !isForgeHostName(host)) return { ok: false, problem: "address", host: null };
    if (this.options.providers.some((provider) => provider.host === host)) {
      return { ok: false, problem: "public-host", host };
    }
    const server = this.serverFor(input.kind);
    const named = kindByName(host);
    if (
      !server ||
      (isPublicForgeHost(host) && !server.hosts?.includes(host)) ||
      (named !== undefined && named !== server.kind)
    ) {
      return { ok: false, problem: "not-server", host };
    }
    const key = input.key.trim();
    if (!(server.keyPattern ?? KEY).test(key)) return { ok: false, problem: "key", host };
    const provider = server.signIn(host);
    const reading = await whoAmI(provider, key);
    if (reading.state !== "ok") {
      const status = reading.status;
      const problem =
        reading.state === "rejected" || status === 403
          ? "refused"
          : status === undefined || status >= 500
            ? "unreachable"
            : "not-server";
      this.log(`sign-in to ${host} with a key was not kept: ${answerOf(reading)}`);
      return { ok: false, problem, host };
    }
    this.onServers.set(host, provider);
    if (this.flight?.flow.host === host || this.starting?.host === host) this.cancel();
    const signIn = await placeNewSignIn(this.reach(), host, {
      user: reading.user,
      login: reading.login,
    });
    if (signIn !== host) this.onServers.set(signIn, provider);
    const before = this.health.get(signIn)?.state ?? "none";
    await this.keepNew(signIn, {
      token: key,
      scopes: reading.scopes ?? [],
      login: reading.login,
      ...(reading.user ? { user: reading.user } : {}),
      createdAt: this.now(),
      kind: server.kind,
      gitUser: reading.gitUser ?? server.gitUser,
    });
    this.health.set(signIn, { state: "ok", login: reading.login });
    if (this.ended?.host === host) this.ended = null;
    this.record(signIn, before, "ok", `signed in with a key, ${answerOf(reading)}`);
    this.signedIn(signIn, before, "ok");
    this.options.onSignedIn?.({ host, kind: server.kind });
    this.pushView();
    return { ok: true, host };
  }

  /**
   * Sign in to a GitHub host through GitHub CLI's own sign-in: github.com,
   * or a GitHub Enterprise host by its address. GitHub CLI is asked for its
   * token and the host who that is, and only a sign-in the host answers for
   * is kept - as the way and the program's path, never the token. The app
   * never runs GitHub CLI's own sign-in.
   */
  async signInWithCli(address: string): Promise<ForgeCliSignInResult> {
    const host = hostOfAddress(address);
    if (!host || !isForgeHostName(host)) return { ok: false, problem: "not-github", host: null };
    const offered = this.options.providers.find((provider) => provider.host === host);
    const server = this.serverFor("github");
    const named = kindByName(host);
    const known = this.knownHosts().find((entry) => entry.host === host)?.kind;
    let provider: ForgeSignInProvider | undefined;
    if (offered) {
      if ((named ?? "github") === "github") provider = offered;
    } else if (
      server &&
      !(isPublicForgeHost(host) && !server.hosts?.includes(host)) &&
      (named ?? "github") === "github" &&
      (known ?? "github") === "github"
    ) {
      provider = server.signIn(host);
    }
    if (!provider) return { ok: false, problem: "not-github", host };
    const program = this.options.cli?.find();
    if (!this.options.cli || !program) return { ok: false, problem: "missing", host };
    const asked = await this.options.cli
      .token(program, host)
      .catch((caught): GitHubCliToken => ({ problem: "failed", reason: messageOf(caught) }));
    if (!("token" in asked)) {
      this.log(`sign-in to ${host} through GitHub CLI was not kept: ${asked.reason}`);
      return { ok: false, problem: asked.problem, host };
    }
    const reading = await whoAmI(provider, asked.token);
    if (reading.state !== "ok") {
      const status = reading.status;
      const problem = reading.state === "rejected" || status === 403 ? "refused" : "unreachable";
      this.log(`sign-in to ${host} through GitHub CLI was not kept: ${answerOf(reading)}`);
      return { ok: false, problem, host };
    }
    if (!offered) this.onServers.set(host, provider);
    if (this.flight?.flow.host === host || this.starting?.host === host) this.cancel();
    const signIn = await placeNewSignIn(this.reach(), host, {
      user: reading.user,
      login: reading.login,
    });
    if (!offered && signIn !== host) this.onServers.set(signIn, provider);
    const before = this.health.get(signIn)?.state ?? "none";
    const replaced = this.usable(signIn);
    this.options.store.replace(signIn, {
      token: "",
      scopes: reading.scopes ?? [],
      login: reading.login,
      ...(reading.user ? { user: reading.user } : {}),
      createdAt: this.now(),
      ...(offered || !server ? {} : { kind: server.kind, gitUser: server.gitUser }),
      way: "cli",
      program,
    });
    this.forgetKept(replaced);
    this.held.delete(signIn);
    this.cliTokens.set(signIn, { token: asked.token, at: this.now() });
    this.health.set(signIn, { state: "ok", login: reading.login });
    if (this.ended?.host === host) this.ended = null;
    this.record(signIn, before, "ok", `signed in through GitHub CLI, ${answerOf(reading)}`);
    this.signedIn(signIn, before, "ok");
    if (!offered && server) this.options.onSignedIn?.({ host, kind: server.kind });
    this.pushView();
    return { ok: true, host };
  }

  /** How a host's sign-in on file is made: GitHub CLI's, or the app's own. */
  wayOf(host: string): "cli" | undefined {
    return this.usable(host)?.way;
  }

  /** The person's Cancel: the code stops being asked about. */
  cancel(): void {
    this.starting?.abort.abort();
    this.starting = undefined;
    const flight = this.flight;
    if (!flight) return;
    this.flight = undefined;
    flight.abort.abort();
    flight.onEnd?.("cancelled");
    this.pushView();
  }

  /** Forget one sign-in by its key: its directory goes, and so does anything said about it. */
  signOut(host: string): void {
    if (
      this.flight?.wanted === host ||
      this.flight?.flow.host === host ||
      this.starting?.host === host
    )
      this.cancel();
    const before = this.health.get(host)?.state ?? "none";
    const record = this.usable(host);
    beforeSignOut(this.reach(), host, record);
    this.options.store.remove(host);
    this.forgetKept(record);
    this.onServers.delete(host);
    this.cliTokens.delete(host);
    this.held.delete(host);
    this.health.delete(host);
    this.ended = null;
    this.record(host, before, "none", "signed out");
    this.changed(host, before, "none");
    this.pushView();
  }

  /**
   * The tick's health read, for every host with a sign-in: the host's own
   * answer to who the person is. Concurrent asks for one host share a read.
   */
  async checkHealth(): Promise<void> {
    this.renewPaused.clear();
    await this.move();
    await Promise.all(this.signedInHosts().map((host) => this.checkHost(host)));
  }

  /** Ask one host now, as the tick would (the integration's Check now). */
  checkNow(host: string): Promise<void> {
    this.renewPaused.clear();
    return this.checkHost(host);
  }

  /**
   * A forge request the host refused as the sign-in (a 401): not proof on
   * its own - the health read asks the host again, and its answer is what
   * the row and the card follow.
   */
  rejected(host: string): void {
    this.cliTokens.delete(host);
    void this.checkHost(host);
  }

  private checkHost(host: string): Promise<void> {
    const running = this.checking.get(host);
    if (running) return running;
    const check = this.readHealth(host).finally(() => this.checking.delete(host));
    this.checking.set(host, check);
    return check;
  }

  private identify(host: string, record: ForgeSignInRecord, login: string | null): void {
    const next = { ...record, login };
    if (record.login !== null && login !== record.login) this.options.store.replace(host, next);
    else this.options.store.write(host, next);
  }

  private async readHealth(host: string): Promise<void> {
    const provider = this.provider(host);
    const record = this.options.store.read(host);
    if (record === undefined) return;
    const before = this.health.get(host);
    let next: Health;
    let answer: string;
    if (record === "unreadable" || !provider) {
      next = { state: "unknown", login: before?.login ?? null };
      answer = "the sign-in file is unreadable";
    } else if (record.way === "cli") {
      const read = await this.readCliHealth(host, provider, record, before);
      if (!read) return;
      ({ next, answer } = read);
    } else {
      let current = record;
      let renewal: Renewal | undefined;
      if (this.expiring(host, current)) {
        renewal = await this.renew(host, current);
        current = this.usable(host) ?? current;
      }
      let got = await this.accessOf(host, current);
      let reading: ForgeWhoAmI =
        "value" in got ? await whoAmI(provider, got.value) : keptReading(got.problem);
      if (
        reading.state === "rejected" &&
        "value" in got &&
        renewal?.outcome !== "renewed" &&
        renews(current)
      ) {
        renewal = await this.renew(host, current);
        if (renewal.outcome === "renewed" || renewal.outcome === "superseded") {
          current = this.usable(host) ?? current;
          got = await this.accessOf(host, current);
          reading = "value" in got ? await whoAmI(provider, got.value) : keptReading(got.problem);
        }
      }
      // Signed out while the read was in flight: nothing to record.
      const latest = this.usable(host);
      if (
        !latest ||
        commitIdentityRevision(latest) !== commitIdentityRevision(record) ||
        keptKey(latest) !== keptKey(current) ||
        ("value" in got && this.tokenNow(host, latest) !== got.value)
      )
        return;
      answer = `${answerOf(reading)}${renewalNote(renewal)}`;
      const login = before?.login ?? latest.login;
      if (reading.state === "ok") {
        next = { state: "ok", login: reading.login };
        // A sign-in an earlier version made learns its account's permanent number here.
        const named = reading.user ? { ...latest, user: reading.user } : latest;
        if (reading.login !== latest.login) this.identify(host, named, reading.login);
        else if (named.user !== latest.user) this.options.store.write(host, named);
      } else if (
        ("problem" in got && got.problem === "absent") ||
        (reading.state === "rejected" && renewal?.outcome !== "unavailable")
      ) {
        // A kept value this computer can never open, such as an entry the
        // first mate took with it to another computer, needs a new sign-in.
        next = { state: "needs_reauth", login };
      } else {
        next = { state: "unavailable", login };
      }
    }
    this.health.set(host, next);
    if (before?.state !== next.state) {
      this.record(host, before?.state ?? "unknown", next.state, answer);
    }
    if (before?.state !== next.state || before?.login !== next.login) {
      this.changed(host, before?.state ?? "unknown", next.state);
      this.pushView();
    }
  }

  /**
   * The health read of a sign-in through GitHub CLI: GitHub CLI asked
   * afresh, then the host asked who that is. GitHub CLI holding no sign-in,
   * or the host refusing it, is `needs_reauth` - only the person signs
   * GitHub CLI in again; a program gone from its path is `unknown`, and one
   * that could not be asked is `unavailable`. Undefined when signed out
   * while it read.
   */
  private async readCliHealth(
    host: string,
    provider: ForgeSignInProvider,
    record: ForgeSignInRecord,
    before: Health | undefined,
  ): Promise<{ next: Health; answer: string } | undefined> {
    this.cliTokens.delete(host);
    const asked = await this.askCli(host, record, true);
    const latest = this.usable(host);
    if (latest?.way !== "cli" || commitIdentityRevision(latest) !== commitIdentityRevision(record))
      return undefined;
    const login = before?.login ?? latest.login;
    if (!("token" in asked)) {
      const state: ForgeSignInState =
        asked.problem === "none"
          ? "needs_reauth"
          : asked.problem === "missing"
            ? "unknown"
            : "unavailable";
      return { next: { state, login }, answer: asked.reason };
    }
    const reading = await whoAmI(provider, asked.token);
    const now = this.usable(host);
    if (now?.way !== "cli" || commitIdentityRevision(now) !== commitIdentityRevision(record))
      return undefined;
    const answer = `through GitHub CLI, ${answerOf(reading)}`;
    if (reading.state === "ok") {
      if (reading.login !== now.login) this.identify(host, now, reading.login);
      return { next: { state: "ok", login: reading.login }, answer };
    }
    this.cliTokens.delete(host);
    return {
      next: { state: reading.state === "rejected" ? "needs_reauth" : "unavailable", login },
      answer,
    };
  }

  /**
   * GitHub CLI's token for a host: the one it gave within the last minute,
   * unless `fresh`, else asked of the program the file names. Concurrent
   * asks for one host share one run.
   */
  private askCli(host: string, record: ForgeSignInRecord, fresh: boolean): Promise<GitHubCliToken> {
    const kept = this.cliTokens.get(host);
    if (!fresh && kept && this.now() - kept.at < GITHUB_CLI_KEPT_MS) {
      return Promise.resolve({ token: kept.token });
    }
    const revision = commitIdentityRevision(record);
    const key = `${host}:${revision}`;
    const running = this.cliAsking.get(key);
    if (running) return running;
    const cli = this.options.cli;
    const program = record.program;
    // With several accounts on the host, GitHub CLI's active one may be another's: name this one.
    const named =
      this.accounts(hostOfSignInKey(host)).length > 1 && record.login ? record.login : undefined;
    const asking = (
      cli && program
        ? cli.token(program, hostOfSignInKey(host), named)
        : Promise.resolve<GitHubCliToken>({
            problem: "missing",
            reason: "GitHub CLI is not available here",
          })
    )
      .catch((caught): GitHubCliToken => ({ problem: "failed", reason: messageOf(caught) }))
      .then((answer) => {
        // Signed out, or signed in another way, while it answered: keep nothing.
        const current = this.usable(host);
        if (!current || commitIdentityRevision(current) !== revision)
          return { problem: "failed" as const, reason: "superseded" };
        if ("token" in answer && current.way === "cli") {
          this.cliTokens.set(host, { token: answer.token, at: this.now() });
        }
        return answer;
      })
      .finally(() => this.cliAsking.delete(key));
    this.cliAsking.set(key, asking);
    return asking;
  }

  private async finish(
    provider: ForgeSignInProvider,
    wait: NonNullable<ForgeSignInProvider["wait"]>,
    code: ForgeDeviceCode,
    flight: Flight,
  ): Promise<void> {
    let result: ForgeDeviceResult;
    try {
      result = await wait(code, flight.abort.signal);
    } catch (caught) {
      if (this.flight !== flight) return;
      this.flight = undefined;
      this.ended = { host: provider.host, end: "failed" };
      this.log(`sign-in to ${provider.host} failed: ${messageOf(caught)}`);
      flight.onEnd?.("failed");
      this.pushView();
      return;
    }
    if (this.flight !== flight) return;
    if (result.outcome === "expired") {
      this.flight = undefined;
      this.ended = { host: provider.host, end: "expired" };
      flight.onEnd?.("expired");
      this.pushView();
      return;
    }
    // The person said no on the host's page, or cancelled here: quiet.
    if (result.outcome !== "signed-in") {
      this.flight = undefined;
      flight.onEnd?.(result.outcome);
      this.pushView();
      return;
    }
    const issuedAt = this.now();
    const reading = await whoAmI(provider, result.token);
    // Cancellation, sign-out or a replacement while the health read answered wins.
    if (this.flight !== flight) return;
    this.flight = undefined;
    const server = provider.server ? this.serverFor(provider.server.kind) : undefined;
    const key = await placeNewSignIn(
      this.reach(),
      provider.host,
      reading.state === "ok" ? { user: reading.user, login: reading.login } : { login: null },
      flight.wanted,
    );
    if (key !== provider.host && provider.applicationId) this.onServers.set(key, provider);
    const before = this.health.get(key)?.state ?? "none";
    const lifetime = lifetimeOf(result, issuedAt);
    await this.keepNew(key, {
      token: result.token,
      scopes: result.scopes,
      login: reading.state === "ok" ? reading.login : null,
      ...(reading.state === "ok" && reading.user ? { user: reading.user } : {}),
      createdAt: this.now(),
      ...lifetime,
      ...(server ? { kind: server.kind, gitUser: server.gitUser } : {}),
      ...(provider.applicationId ? { applicationId: provider.applicationId } : {}),
    });
    const state: ForgeSignInState =
      reading.state === "ok" ? "ok" : reading.state === "rejected" ? "needs_reauth" : "unavailable";
    this.health.set(key, {
      state,
      login: reading.state === "ok" ? reading.login : null,
    });
    this.record(
      key,
      before,
      state,
      `signed in, ${answerOf(reading)}${lifetime.expiresAt ? `, short-lived until ${isoOf(lifetime.expiresAt)}` : ""}`,
    );
    this.signedIn(key, before, state);
    if (server) this.options.onSignedIn?.({ host: provider.host, kind: server.kind });
    flight.onEnd?.("signed-in");
    this.pushView();
  }

  /**
   * The app's start or quit in the health log, one line per host that
   * offers a sign-in, once anyone has signed in here (the store exists):
   * whether a sign-in is on file and since when, and its last health read -
   * never the sign-in. A sign-in that dies while the app is closed is then
   * bracketed by the quit that last saw it and the start after.
   */
  recordApp(moment: "start" | "quit"): void {
    if (!existsSync(this.options.store.root)) return;
    const servers = this.knownHosts()
      .map(({ host }) => host)
      .filter((host) => this.options.store.read(host) !== undefined);
    const further = this.signedInHosts().filter((key) => !isFirstSignInKey(key));
    for (const host of [
      ...this.options.providers.map((provider) => provider.host),
      ...servers,
      ...further,
    ]) {
      const record = this.options.store.read(host);
      const onFile =
        record === undefined
          ? "not signed in"
          : record === "unreadable"
            ? "the sign-in file is unreadable"
            : `signed in${record.way === "cli" ? " through GitHub CLI" : ""} since ${isoOf(record.createdAt)}${record.expiresAt ? `, short-lived until ${isoOf(record.expiresAt)}` : ""}`;
      const state = this.health.get(host)?.state;
      const lastRead = state && state !== "unknown" ? `, last read ${state}` : "";
      this.write(`${isoOf(this.now())} ${host} app ${moment}: ${onFile}${lastRead}`);
    }
  }

  /**
   * Renew a short-lived sign-in with its refresh token, one renewal at a
   * time per host: a refresh token works once, so two racing would spend it
   * twice and the second would read as a refusal.
   */
  private renew(host: string, record: ForgeSignInRecord, inMove = false): Promise<Renewal> {
    const running = this.renewing.get(host);
    if (running) return running;
    // A renewal answered after a move rewrote the file would read as
    // superseded and drop the host's new refresh token, so one asked during a
    // move waits for it. A move that rewrote the file renewed a renewing
    // sign-in itself; one that left the file as it was (nothing to move, or
    // Secrets or the seal refused) leaves the renewal to be run here.
    const moving = inMove ? undefined : this.moving.get(host);
    if (moving)
      return moving.then(() => {
        const now = this.usable(host);
        return now && sameLasting(now, record)
          ? this.renew(host, now)
          : ({ outcome: "superseded" } as const);
      });
    const renewal = this.runRenewal(host, record).finally(() => this.renewing.delete(host));
    this.renewing.set(host, renewal);
    return renewal;
  }

  private async runRenewal(host: string, record: ForgeSignInRecord): Promise<Renewal> {
    // A new, unfinished registration may be cached for Retry; it never renews the saved sign-in.
    const provider =
      record.applicationId && record.kind
        ? this.serverFor(record.kind)?.signIn(hostOfSignInKey(host), record.applicationId)
        : this.provider(host);
    const kept = keptOf(record);
    const renewWith = provider?.renew;
    if (!renewWith || !renews(record)) {
      return { outcome: "unavailable", reason: "nothing renews this sign-in" };
    }
    const asked = (refresh: string) =>
      renewWith(refresh).catch(
        (caught): ForgeRenewal => ({ outcome: "unavailable", reason: messageOf(caught) }),
      );
    let answer: ForgeRenewal;
    if (kept) {
      const used = await this.spendKept(host, record, kept, "renew", asked);
      answer =
        "value" in used ? used.value : { outcome: "unavailable", reason: keptReason(used.problem) };
      // Each attempt is a Secrets use in Use history: an outage waits for the tick, not each request.
      if (answer.outcome === "unavailable") this.renewPaused.add(keptKey(record));
      if (!("value" in used)) return answer;
    } else answer = await asked(record.refreshToken as string);
    // Signed out, or signed in afresh, while the host answered: the file is
    // no longer this sign-in's, and nothing here may overwrite it.
    const now = this.usable(host);
    if (!now || !sameLasting(now, record)) return { outcome: "superseded" };
    const at = this.now();
    if (answer.outcome === "renewed") {
      const lifetime = lifetimeOf(answer, at);
      const scopes = answer.scopes.length > 0 ? answer.scopes : now.scopes;
      if (kept) await this.keepRenewed(host, now, kept, answer, scopes, lifetime);
      else {
        const { refreshToken: _spent, expiresAt: _ended, refreshExpiresAt: _lapsed, ...rest } = now;
        this.options.store.write(host, { ...rest, token: answer.token, scopes, ...lifetime });
      }
      this.write(
        `${isoOf(at)} ${host} sign-in renewed${lifetime.expiresAt ? `, short-lived until ${isoOf(lifetime.expiresAt)}` : ""}`,
      );
      this.options.onRenewed?.(host);
      return { outcome: "renewed" };
    }
    if (answer.outcome === "refused") {
      // A refused refresh token never works again: keep the sign-in, drop it.
      if (kept) await this.keepRefused(host, now, kept);
      else {
        const { refreshToken: _refused, refreshExpiresAt: _lapsed, ...rest } = now;
        this.options.store.write(host, rest);
      }
    }
    this.write(`${isoOf(at)} ${host} sign-in renewal ${answer.outcome} (${answer.reason})`);
    return answer;
  }

  /**
   * A kept sign-in's renewal: the new lasting value replaces the old one in
   * its custody (in place, under the same Secrets reference), the new token
   * stays in memory, and the file keeps only when each ends. A custody that
   * cannot take it now leaves the values in the file, as on a computer
   * with none, and the next move takes them again.
   */
  private async keepRenewed(
    host: string,
    record: ForgeSignInRecord,
    kept: KeptSignIn,
    answer: ForgeIssued,
    scopes: string[],
    lifetime: Pick<ForgeSignInRecord, "refreshToken" | "expiresAt" | "refreshExpiresAt">,
  ): Promise<void> {
    const {
      refreshToken: _spent,
      expiresAt: _ended,
      refreshExpiresAt: _lapsed,
      sealed: _old,
      renews: _was,
      ...rest
    } = record;
    const values = this.values;
    const stored = values
      ? await values.keep(
          answer.refreshToken ?? answer.token,
          this.labelOf(host, record),
          intoOf(record, kept),
        )
      : undefined;
    const now = this.usable(host);
    if (!now || !sameLasting(now, record)) {
      // Signed out while it was kept: the entry a sign-out forgot must not come back.
      if (stored) this.forgetValue(stored);
      return;
    }
    if (!stored) {
      this.options.store.write(host, { ...rest, token: answer.token, scopes, ...lifetime });
      return;
    }
    const { refreshToken: _new, ...times } = lifetime;
    const next: ForgeSignInRecord = {
      ...rest,
      ...stored,
      token: "",
      scopes,
      ...times,
      ...(answer.refreshToken ? { renews: true as const } : {}),
    };
    this.options.store.write(host, next);
    this.held.set(host, {
      from: keptKey(next),
      token: answer.token,
      ...(times.expiresAt !== undefined ? { expiresAt: times.expiresAt } : {}),
    });
  }

  /**
   * A kept refresh token the host refused: the token in memory, when one
   * is, becomes the lasting value, as a file keeps its token once its
   * refresh token is dropped; without one the sign-in reads as a token the
   * host refuses, so it asks to be made again.
   */
  private async keepRefused(
    host: string,
    record: ForgeSignInRecord,
    kept: KeptSignIn,
  ): Promise<void> {
    const { renews: _refused, refreshExpiresAt: _lapsed, ...rest } = record;
    const held = this.heldFor(host, record);
    const stored =
      held && this.values
        ? await this.values.keep(held.token, this.labelOf(host, record), intoOf(record, kept))
        : undefined;
    const now = this.usable(host);
    if (!now || !sameLasting(now, record)) return;
    const next: ForgeSignInRecord = stored ? { ...rest, ...stored } : rest;
    this.options.store.write(host, next);
    if (held && stored) this.held.set(host, { from: keptKey(next), token: held.token });
  }

  /** One use of a kept value; an answer that it can never open here is remembered for health. */
  private async spendKept<T>(
    host: string,
    record: ForgeSignInRecord,
    kept: KeptSignIn,
    use: "read" | "renew",
    work: (value: string) => Promise<T>,
  ): Promise<KeptAnswer<T>> {
    if (!this.values) return { problem: "unavailable" };
    const answer = await this.values
      .use({ host, name: this.provider(host)?.name ?? host, kept, use, work })
      .catch((): KeptAnswer<T> => ({ problem: "unavailable" }));
    if ("problem" in answer && answer.problem === "absent") this.unopenable.add(keptKey(record));
    return answer;
  }

  /**
   * The token a request sends: the file's, or a kept sign-in's from memory,
   * read once from its custody where nothing renews it. A kept sign-in that
   * renews gets its token only from a renewal.
   */
  private async accessOf(host: string, record: ForgeSignInRecord): Promise<KeptAnswer<string>> {
    const kept = keptOf(record);
    if (!kept) return { value: record.token };
    const held = this.heldFor(host, record);
    if (held) return { value: held.token };
    if (this.unopenable.has(keptKey(record))) return { problem: "absent" };
    if (record.renews) return { problem: "unavailable" };
    const running = this.reading.get(host);
    if (running) return running;
    const read = this.spendKept(host, record, kept, "read", async (value) => value)
      .then((answer) => {
        const now = this.usable(host);
        if ("value" in answer && now && keptKey(now) === keptKey(record))
          this.held.set(host, { from: keptKey(record), token: answer.value });
        return answer;
      })
      .finally(() => this.reading.delete(host));
    this.reading.set(host, read);
    return read;
  }

  /** The token a request would send now, without asking any custody. */
  private tokenNow(host: string, record: ForgeSignInRecord): string | undefined {
    return keptOf(record) ? this.heldFor(host, record)?.token : record.token;
  }

  private heldFor(host: string, record: ForgeSignInRecord): Held | undefined {
    const held = this.held.get(host);
    return held && held.from === keptKey(record) ? held : undefined;
  }

  /**
   * A new sign-in, kept where this computer keeps them: its token never
   * reaches the file when the custody takes it. One the custody cannot take
   * now is written whole, as before, and moves on the next tick. The
   * sign-in it replaces has its kept value forgotten.
   */
  private async keepNew(host: string, record: ForgeSignInRecord): Promise<void> {
    const before = this.usable(host);
    const id = randomUUID();
    const values = this.values;
    const stored = values
      ? await values
          .keep(record.refreshToken ?? record.token, this.labelOf(host, record), undefined)
          .catch(() => undefined)
      : undefined;
    if (!stored) {
      this.held.delete(host);
      this.options.store.replace(host, record);
      this.forgetKept(before);
      return;
    }
    const { token, refreshToken, ...rest } = record;
    const next: ForgeSignInRecord = {
      ...rest,
      id,
      token: "",
      ...stored,
      ...(refreshToken ? { renews: true as const } : {}),
    };
    this.options.store.replace(host, next);
    this.forgetKept(before);
    const saved = this.usable(host) ?? next;
    this.held.set(host, {
      from: keptKey(saved),
      token,
      ...(refreshToken && record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    });
  }

  /** Forgets a replaced or signed-out sign-in's kept value, unless a sign-in on file still names it. */
  private forgetKept(record: ForgeSignInRecord | undefined): void {
    if (record?.secret) this.forgetValue({ secret: record.secret });
  }

  /**
   * Forgets a kept Secrets entry no file names, now or, where Secrets cannot
   * answer, on a later move; a seal goes with its file.
   */
  private forgetValue(kept: KeptSignIn): void {
    if (!("secret" in kept)) return;
    const named = this.signedInHosts().some((host) => this.usable(host)?.secret === kept.secret);
    if (named) return;
    const values = this.values;
    const forgotten = values ? values.forget(kept).catch(() => false) : Promise.resolve(false);
    void forgotten.then((gone) => {
      if (gone) return;
      const left = this.options.store.forgetting();
      if (!left.some((entry) => "secret" in entry && entry.secret === kept.secret))
        this.writeForgetting([...left, kept]);
    });
  }

  /**
   * Forgets each entry a sign-out left, unless a sign-in on file names it
   * again. One pass at a time: two would each write back what they read.
   */
  private forgetLeft(): Promise<void> {
    if (this.forgettingLeft) return this.forgettingLeft;
    const pass = this.runForgetLeft().finally(() => {
      this.forgettingLeft = undefined;
    });
    this.forgettingLeft = pass;
    return pass;
  }

  private async runForgetLeft(): Promise<void> {
    const left = this.options.store.forgetting();
    if (left.length === 0 || !this.values) return;
    const named = new Set(
      this.signedInHosts()
        .map((host) => this.usable(host)?.secret)
        .filter((ref): ref is string => ref !== undefined),
    );
    const still: KeptSignIn[] = [];
    for (const entry of left) {
      if ("secret" in entry && named.has(entry.secret)) continue;
      if (!(await this.values.forget(entry).catch(() => false))) still.push(entry);
    }
    // Only what this pass read is settled: a forget refused meanwhile is added again.
    const read = new Set(left.map(keptName));
    const added = this.options.store.forgetting().filter((entry) => !read.has(keptName(entry)));
    this.writeForgetting([...still, ...added]);
  }

  private writeForgetting(entries: KeptSignIn[]): void {
    try {
      this.options.store.setForgetting(entries);
    } catch (caught) {
      // i18n-exempt: a line for the console log, never shown to a person
      this.log(`could not note an entry to forget: ${messageOf(caught)}`);
    }
  }

  /**
   * One host's move into this computer's custody: from its file, or, at a
   * home, from a seal the computer's work half made before a first mate
   * arrived here. A Secrets entry's reference is written to the file first,
   * then the value is kept under it, then the token fields leave the file,
   * so an interrupted move repeats onto the same entry. A sign-in that
   * renews renews once right after, so the values that sat in the file
   * stop working.
   */
  private moveHost(host: string): Promise<void> {
    const running = this.moving.get(host);
    if (running) return running;
    const move = this.runMove(host)
      .catch((caught) => this.log(`could not move the sign-in for ${host}: ${messageOf(caught)}`))
      .finally(() => {
        if (this.moving.get(host) === move) this.moving.delete(host);
      });
    this.moving.set(host, move);
    return move;
  }

  private async runMove(host: string): Promise<void> {
    // A renewal already running finishes on the file it read before the move reads it.
    await this.renewing.get(host);
    const values = this.values;
    let record = this.usable(host);
    if (!values || !record || record.way === "cli") return;
    const fromSeal = values.kind === "secret" && keptOf(record) !== undefined && !!record.sealed;
    if (keptOf(record) && !fromSeal) return;
    const label = this.labelOf(host, record);
    let lasting: string;
    let renewing: boolean;
    if (fromSeal) {
      const opened = await this.spendKept(
        host,
        record,
        { sealed: record.sealed as string },
        "read",
        async (value) => value,
      );
      if (!("value" in opened)) return;
      lasting = opened.value;
      renewing = record.renews === true;
    } else {
      renewing = record.refreshToken !== undefined;
      lasting = record.refreshToken ?? record.token;
    }
    const id = record.id ?? randomUUID();
    let into: KeptSignIn | undefined = record.secret ? { secret: record.secret } : undefined;
    if (!into && values.reserve) {
      into = await values.reserve(label);
      if (!into) return;
      const now = this.usable(host);
      if (!now || !sameLasting(now, record)) return;
      record = { ...now, id, ...into };
      this.options.store.write(host, record);
    }
    const stored = await values.keep(lasting, label, into).catch(() => undefined);
    if (!stored) return;
    const now = this.usable(host);
    if (!now || !sameLasting(now, record)) return;
    const { token, refreshToken: _refresh, sealed: _seal, renews: _renews, ...rest } = now;
    const next: ForgeSignInRecord = {
      ...rest,
      id,
      token: "",
      ...stored,
      ...(renewing ? { renews: true as const } : {}),
    };
    this.options.store.write(host, next);
    this.write(`${isoOf(this.now())} ${host} sign-in moved out of its file`);
    if (!renewing) {
      if (token) this.held.set(host, { from: keptKey(next), token });
      return;
    }
    await this.renew(host, next, true);
  }

  /** The Secrets entry's name: the host's and the account's, kept with the entry. */
  private labelOf(host: string, record: Pick<ForgeSignInRecord, "login">): string {
    return m.integrationsForgeSignInKeyLabel({
      name: this.provider(host)?.name ?? host,
      account: record.login ?? host,
    });
  }

  private usable(host: string): ForgeSignInRecord | undefined {
    const record = this.options.store.read(host);
    return record && record !== "unreadable" ? record : undefined;
  }

  /** Whether a sign-in that renews needs its renewal now: its token ends soon, or none is in memory. */
  private expiring(host: string, record: ForgeSignInRecord): boolean {
    if (!renews(record)) return false;
    if (keptOf(record)) {
      if (this.unopenable.has(keptKey(record)) || this.renewPaused.has(keptKey(record)))
        return false;
      const held = this.heldFor(host, record);
      if (!held) return true;
      return held.expiresAt !== undefined && this.now() >= held.expiresAt - RENEW_LEAD_MS;
    }
    return record.expiresAt !== undefined && this.now() >= record.expiresAt - RENEW_LEAD_MS;
  }

  private record(
    host: string,
    from: ForgeSignInState | "none",
    to: ForgeSignInState | "none",
    answer: string,
  ): void {
    this.write(`${isoOf(this.now())} ${host} sign-in ${from} -> ${to} (${answer})`);
  }

  /** A log that cannot be written never stops a read, a sign-in or a quit. */
  private write(line: string): void {
    this.log(line);
    try {
      this.options.store.appendHealth(line);
    } catch (caught) {
      this.log(`could not write the health log: ${messageOf(caught)}`);
    }
  }

  private changed(
    host: string,
    from: ForgeSignInState | "none",
    to: ForgeSignInState | "none",
  ): void {
    if (from === to) return;
    this.options.onHealthChange?.({
      host: hostOfSignInKey(host),
      key: host,
      login: this.usable(host)?.login ?? this.health.get(host)?.login ?? null,
      name: this.provider(host)?.name ?? hostOfSignInKey(host),
      from,
      to,
    });
  }

  /**
   * A new sign-in kept: its health change, or, when the host was already
   * ok, the new token that work a refusal held (a git fetch the old key
   * could not make) waits for.
   */
  private signedIn(
    host: string,
    from: ForgeSignInState | "none",
    to: ForgeSignInState | "none",
  ): void {
    if (from === "ok" && to === "ok") this.options.onRenewed?.(host);
    else this.changed(host, from, to);
  }

  /** Every sign-in on file by its key, readable or not. */
  private signedInHosts(): string[] {
    return this.options.store.keys().filter((key) => this.options.store.read(key) !== undefined);
  }

  /**
   * The host's sign-in: one that offers a code, else the sign-in of a host
   * on the person's own server this service knows (`knownHosts`), or one a
   * kind of server by its name alone (a `.ghe.com` host), with a key.
   */
  private provider(key: string): ForgeSignInProvider | undefined {
    const host = hostOfSignInKey(key);
    const offered = this.options.providers.find((provider) => provider.host === host);
    if (offered) return offered;
    if (!isForgeHostName(host)) return undefined;
    const made = this.onServers.get(key);
    if (made) return made;
    const kind = this.knownHosts().find((entry) => entry.host === host)?.kind ?? kindByName(host);
    const server = kind ? this.serverFor(kind) : undefined;
    if (!server) return undefined;
    // Each account renews through the application it signed in with.
    const record = this.usable(key);
    const provider = server.signIn(host, record?.applicationId);
    this.onServers.set(key, provider);
    return provider;
  }

  private serverFor(kind: string): ForgeServer | undefined {
    return this.options.servers?.find((server) => server.kind === kind);
  }

  private pushView(): void {
    this.options.push(this.view());
  }

  private log(message: string): void {
    this.options.log?.(`[forge] ${message}`);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
