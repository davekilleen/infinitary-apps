import { withoutSignIns } from "@shared/forge";
import { saidPart } from "@shared/i18n/said";
import { SaidError } from "@shared/i18n/saidError";
import type { HostChildProcess, HostChildSpawner } from "../host";

/** One git to run and its limits, as `runGitProcess` takes them, with no abort signal: a stop travels as a message. */
export type GitRun = {
  env: NodeJS.ProcessEnv;
  maxBuffer: number;
  timeoutMs?: number;
  limitMs?: number;
  input?: string;
  ownGroup?: boolean;
};

/** A git that had not answered within the `limitMs` its caller gave it, and was stopped. */
export class GitTookTooLong extends SaidError {
  override readonly name = "GitTookTooLong";
  constructor() {
    super(saidPart("crewmateGitTookTooLong"));
  }
}

/** A failure's class, message and own fields, since a message between processes drops an error's own fields. */
export type GitFailure = { kind: string; message: string; fields: Record<string, unknown> };

export type GitHelperParentMessage =
  | {
      type: "run";
      id: number;
      file: string;
      args: readonly string[];
      run: GitRun;
      /** The caller holds an abort signal, so git leads a group of its own as it does when started directly. */
      abortable: boolean;
    }
  | { type: "registered"; id: number }
  | { type: "abort"; id: number };

export type GitHelperChildMessage =
  | { type: "ready" }
  | { type: "started"; id: number; pid: number; ownGroup: boolean }
  | { type: "ended"; id: number; stdout: string }
  | { type: "failed"; id: number; failure: GitFailure };

/**
 * How long after a helper was started the next may be. Starting one costs the
 * main thread what the helper saves it, so one that keeps ending must not be
 * started again at every git.
 */
export const HELPER_RESTART_MS = 60_000;

type Pending = {
  cmd: string;
  resolve: (stdout: string) => void;
  reject: (error: Error) => void;
  signal: AbortSignal | undefined;
  onAbort: () => void;
  git?: { pid: number; ownGroup: boolean };
};

/**
 * The one small process that starts the app's gits on Linux, where starting a
 * program copies the page tables of the process that starts it: the main
 * thread waits longer the more memory the app holds. Elsewhere a start does
 * not grow so, and git is started directly.
 *
 * The helper runs the same code a direct start does (`runGitDirectly`), its
 * output limits, time limits and group stops included, and lives as long as
 * the app. No git waits for it: until it says it is ready, and after it ended,
 * `run` answers undefined and the caller starts git itself. A helper that ends
 * with gits running while the app runs takes their limits with it, so each is
 * stopped and fails; none is run a second time, since it may have written
 * already. The end a quit gives the helper is not told here
 * (`HostCapabilities.gitHelperProcess`), so those gits run on.
 */
export class GitHelper {
  private child: HostChildProcess | undefined;
  private ready = false;
  private disposed = false;
  private startedAt: number | undefined;
  private lastId = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly spawner: HostChildSpawner,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The run's output, or undefined while no helper is ready to take it. */
  run(
    file: string,
    args: readonly string[],
    run: GitRun,
    signal: AbortSignal | undefined,
  ): Promise<string> | undefined {
    if (this.disposed) return undefined;
    if (!this.child) this.start();
    const child = this.child;
    if (!child || !this.ready) return undefined;
    return new Promise((resolve, reject) => {
      const id = ++this.lastId;
      const onAbort = () =>
        child.postMessage({ type: "abort", id } satisfies GitHelperParentMessage);
      this.pending.set(id, { cmd: commandLine(file, args), resolve, reject, signal, onAbort });
      signal?.addEventListener("abort", onAbort, { once: true });
      child.postMessage({
        type: "run",
        id,
        file,
        args,
        run,
        abortable: signal !== undefined,
      } satisfies GitHelperParentMessage);
    });
  }

  /** Ends the helper and starts no other; what it still runs is stopped and fails. */
  dispose(): void {
    this.disposed = true;
    const child = this.child;
    this.ended();
    child?.kill();
  }

  private start(): void {
    const now = this.now();
    if (this.startedAt !== undefined && now - this.startedAt < HELPER_RESTART_MS) return;
    this.startedAt = now;
    let child: HostChildProcess;
    try {
      child = this.spawner.spawn();
    } catch (error) {
      // i18n-exempt: a line of the app's own log, never shown
      console.warn(`[git] the git helper did not start: ${String(error)}`);
      return;
    }
    this.child = child;
    child.onMessage((message) => {
      if (this.child === child) this.heard(message as GitHelperChildMessage, child);
    });
    child.onExit((code) => {
      if (this.child !== child) return;
      // i18n-exempt: a line of the app's own log, never shown
      console.warn(`[git] the git helper ended (${code}); git starts directly until the next one`);
      this.ended();
    });
  }

  private heard(message: GitHelperChildMessage, child: HostChildProcess): void {
    if (message.type === "ready") {
      this.ready = true;
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.type === "started") {
      pending.git = { pid: message.pid, ownGroup: message.ownGroup };
      child.postMessage({ type: "registered", id: message.id } satisfies GitHelperParentMessage);
      return;
    }
    this.forget(message.id, pending);
    if (message.type === "ended") pending.resolve(message.stdout);
    else pending.reject(failureFrom(message.failure, pending.signal));
  }

  private ended(): void {
    this.child = undefined;
    this.ready = false;
    for (const [id, pending] of this.pending) {
      this.forget(id, pending);
      if (pending.git) stopGit(pending.git);
      const cmd = withoutSignIns(pending.cmd);
      pending.reject(
        Object.assign(new Error(`Command failed: ${cmd}\nthe process that ran it ended`), {
          code: null,
          killed: false,
          signal: "SIGTERM",
          cmd,
          stdout: "",
          stderr: "",
        }),
      );
    }
  }

  private forget(id: number, pending: Pending): void {
    this.pending.delete(id);
    pending.signal?.removeEventListener("abort", pending.onAbort);
  }
}

export function commandLine(file: string, args: readonly string[]): string {
  return [file, ...args].join(" ");
}

export function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

export function failureOf(error: Error): GitFailure {
  // A minified build renames the class but not the name it gives itself.
  const kind = error instanceof GitTookTooLong ? error.name : error.constructor.name;
  return { kind, message: error.message, fields: { ...error } };
}

function failureFrom(failure: GitFailure, signal: AbortSignal | undefined): Error {
  // The abort's reason is the caller's own object, so its error is made here.
  if (failure.fields.name === "AbortError" && signal?.aborted)
    return Object.assign(abortError(signal), failure.fields);
  // Callers tell this one by its class, and a window words it by its fact.
  if (failure.kind === "GitTookTooLong") return Object.assign(new GitTookTooLong(), failure.fields);
  const Kind = { RangeError, TypeError }[failure.kind] ?? Error;
  return Object.assign(new Kind(failure.message), failure.fields);
}

function stopGit(git: { pid: number; ownGroup: boolean }): void {
  try {
    process.kill(git.ownGroup ? -git.pid : git.pid, "SIGTERM");
  } catch {
    // ESRCH: it ended before its helper did.
  }
}
