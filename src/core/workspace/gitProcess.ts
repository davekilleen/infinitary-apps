import { withoutSignIns } from "@shared/forge";
import { saidPart } from "@shared/i18n/said";
import { SaidError } from "@shared/i18n/saidError";
import type { HostChildSpawner } from "../host";
import { processRoots } from "../placed/processRoots";
import { hostPlatform } from "../platform";
import { type ProgramEnd, startProgram, startProgramInline } from "../programThread";
import { abortError, commandLine, GitHelper, type GitRun } from "./gitHelper";

let helper: GitHelper | undefined;

/**
 * Takes the process that starts this app's gits (`GitHelper`), on Linux alone.
 * Each composition that stays up names it before anything runs git; with none,
 * as in a test, every git is started directly. A second composition in the
 * same process keeps the helper the first took, since ending it would stop the
 * gits it runs. The answer lets it go again.
 */
export function adoptGitHelper(spawner: HostChildSpawner | undefined): () => void {
  if (!helper && spawner && hostPlatform() === "linux") helper = new GitHelper(spawner);
  const adopted = helper;
  return () => {
    adopted?.dispose();
    if (helper === adopted) helper = undefined;
  };
}

/** Runs one git (`runGitDirectly`), through the git helper while one is ready. */
export function runGitProcess(
  file: string,
  args: readonly string[],
  options: GitRun & { signal?: AbortSignal; onStart?: (pid: number) => void },
): Promise<string> {
  // Copying a project records its git synchronously so a destination crash
  // cannot leave an unrecorded git writing into the folder an undo removes.
  if (options.onStart) return runGitDirectly(file, args, options);
  const { signal, ...run } = options;
  // An aborted run starts nothing, wherever it would have run.
  const helped = signal?.aborted ? undefined : helper?.run(file, args, run, signal);
  return helped ?? runGitDirectly(file, args, options);
}

/** A git that had not answered within the `limitMs` its caller gave it, and was stopped. */
export class GitTookTooLong extends SaidError {
  override readonly name = "GitTookTooLong";
  constructor() {
    super(saidPart("crewmateGitTookTooLong"));
  }
}

/**
 * One git process the host runs (`git.ts`), on the programs' thread
 * (`programThread.ts`), and its output: the whole of stdout, at most
 * `maxBuffer` bytes a stream. A failure carries `stdout`, `stderr`, `cmd`,
 * the exit `code`, the `signal` that ended it and `killed` once the time
 * limit stopped it, as `execFile`'s did; an abort rejects with an
 * `AbortError`.
 *
 * A run that can be stopped - a time limit or an abort signal - leads a
 * process group of its own, and a stop ends the whole group. Git starts
 * its remote helpers as its own children: `git remote-http` and the
 * `git-remote-http` under it for an http origin, `ssh` for an ssh one.
 * Stopping git alone left them running with no parent, holding the host's
 * connection until the host dropped it, two more for every stopped attempt
 * (INF-3158). A program that put itself in a session of its own, as git's
 * detached maintenance does, is not stopped. Windows has no process group
 * to signal: there a stop ends git alone, as before.
 *
 * `timeoutMs` counts on the calling thread, from the call. `limitMs` counts
 * where git runs, from its start, so time the app's own thread is held is
 * never git's (#2707); past it the run fails with `GitTookTooLong`.
 *
 * `ownGroup` asks for such a group for a run nothing here stops, so a Ctrl-C
 * in the terminal that started the app does not reach it either.
 *
 * Nothing ends such a group with the app, so `onStart` hears git's number
 * before the app does anything else, for a caller that has to end it after
 * a restart; when it throws, git is stopped and the run fails with that.
 * Such a git starts on the calling thread, since a number sent from another
 * thread would come after the app had gone on.
 *
 * `launchGate` holds git back until `register`'s `permit` is called, so the app
 * can record the process before git runs at all (scripts/git-start-gate.c).
 * The time limit is git's own, so it starts with the permission.
 */
export async function runGitDirectly(
  file: string,
  args: readonly string[],
  options: GitRun & {
    signal?: AbortSignal;
    onStart?: (pid: number, ownGroup: boolean) => void;
    launchGate?: {
      file: string;
      register: (pid: number, ownGroup: boolean, permit: () => void) => void;
    };
  },
): Promise<string> {
  const { env, maxBuffer, timeoutMs, limitMs, input, signal, onStart, launchGate } = options;
  const cmd = commandLine(file, args);
  if (signal?.aborted)
    throw Object.assign(abortError(signal), { cmd: withoutSignIns(cmd), stdout: "", stderr: "" });
  const ownGroup =
    (options.ownGroup || Boolean(timeoutMs) || Boolean(limitMs) || signal !== undefined) &&
    hostPlatform() !== "win32";
  const program = {
    file,
    args,
    env,
    maxBuffer,
    ownGroup,
    ...(input === undefined ? {} : { input }),
    ...(limitMs ? { limitMs } : {}),
  };
  const here =
    onStart || launchGate
      ? startProgramInline(launchGate ? { ...program, gate: launchGate.file } : program)
      : undefined;
  const run = here ?? startProgram(program);
  // One on the programs' thread needs no mark: that thread says what it runs (`programsRunning`).
  // In the Linux git helper this marks that process's own list, which nothing reads; the app
  // knows such a git by its `started` message (`gitHelper.ts`), and only a Mac reads the marks.
  const unmark = here?.pid === undefined ? undefined : processRoots.addOwnWork(here.pid);
  let asked = false;
  let why: Error | undefined;
  const stop = (reason?: Error): void => {
    if (asked) return;
    asked = true;
    why = reason;
    run.stop();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startTimeLimit = () => {
    if (timeoutMs) timer = setTimeout(() => stop(), timeoutMs);
  };
  if (!launchGate) startTimeLimit();
  const onAbort = () => stop(signal && abortError(signal));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (here?.pid !== undefined) {
      if (launchGate)
        launchGate.register(here.pid, ownGroup, () => {
          if (here.permit()) startTimeLimit();
        });
      else onStart?.(here.pid, ownGroup);
    }
  } catch (caught) {
    stop(caught instanceof Error ? caught : new Error(String(caught)));
  }
  const end = await run.ended;
  unmark?.();
  if (timer) clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const failure = gitError(cmd, end, why);
  if (failure) throw failure;
  return end.stdout;
}

/**
 * The failure an end stands for, or undefined for a git that did its work; `why` is the reason it was stopped, which a time limit has none of.
 * Failures are logged, kept on records and served, so the command and git's own words lose any
 * sign-in in an address they name.
 */
function gitError(ran: string, end: ProgramEnd, why: Error | undefined): Error | undefined {
  const { stdout, code, signal, stopped, late, over } = end;
  let error = end.error;
  if (over)
    error = Object.assign(new RangeError(`${over} maxBuffer length exceeded`), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  else if (late) error = new GitTookTooLong();
  else if (stopped) error ??= why;
  if (!error && code === 0 && signal === null) return undefined;
  const cmd = withoutSignIns(ran);
  const stderr = withoutSignIns(end.stderr);
  error ??= Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
    code,
    killed: stopped,
    signal,
  });
  return Object.assign(error, { cmd, stdout, stderr });
}
