import { type StdioPipe, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { getSystemErrorName } from "node:util";
import type { HostChildSpawner } from "../host";
import { hostPlatform } from "../platform";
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

/**
 * One git process the host runs (`git.ts`), and its output: the whole of
 * stdout, at most `maxBuffer` bytes a stream. A failure carries `stdout`,
 * `stderr`, `cmd`, the exit `code`, the `signal` that ended it and
 * `killed` once the time limit stopped it, as `execFile`'s did; an abort
 * rejects with an `AbortError`.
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
 * `ownGroup` asks for such a group for a run nothing here stops, so a Ctrl-C
 * in the terminal that started the app does not reach it either.
 *
 * Nothing ends such a group with the app, so `onStart` hears git's number
 * before the app does anything else, for a caller that has to end it after
 * a restart; when it throws, git is stopped and the run fails with that.
 */
export function runGitDirectly(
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
  const { launchGate, maxBuffer, timeoutMs, signal } = options;
  const cmd = commandLine(file, args);
  const ownGroup =
    (options.ownGroup || Boolean(timeoutMs) || signal !== undefined) && hostPlatform() !== "win32";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    const stdio: StdioPipe[] = launchGate
      ? ["pipe", "pipe", "pipe", "pipe", "pipe"]
      : ["pipe", "pipe", "pipe"];
    const child = spawn(launchGate?.file ?? file, launchGate ? [file, ...args] : args, {
      env: options.env,
      detached: ownGroup,
      stdio,
    });
    if (options.input !== undefined) {
      // A git that ended before it read all of it breaks the pipe; its exit says why.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    let failure: Error | undefined;
    let permitFailure: Error | undefined;
    let killed = false;
    let settled = false;
    const stop = (why?: Error): void => {
      if (killed || child.exitCode !== null || child.signalCode !== null) return;
      killed = true;
      failure ??= why;
      // Its helpers hold these pipes too: the run ends when git does.
      child.stdout.destroy();
      child.stderr.destroy();
      try {
        if (ownGroup && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startExecutionTimer = () => {
      if (timeoutMs && timer === undefined) timer = setTimeout(() => stop(), timeoutMs);
    };
    if (!launchGate) startExecutionTimer();
    const onAbort = () => stop(signal ? abortError(signal) : undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (code: number | null, ended: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(output.stdout).toString("utf8");
      const stderr = Buffer.concat(output.stderr).toString("utf8");
      // The time limit's stop cut its output off, so a git it stopped is never
      // an answer: one that had ended cleanly before a busy main thread
      // reached its limit would otherwise read as saying nothing.
      if (!failure && !killed && code === 0 && ended === null) {
        resolve(stdout);
        return;
      }
      const error =
        failure ??
        (code === null && ended === null ? permitFailure : undefined) ??
        Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
          code,
          killed,
          signal: ended,
        });
      reject(Object.assign(error, { cmd, stdout, stderr }));
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        const room = maxBuffer - bytes[stream];
        bytes[stream] += chunk.length;
        output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
        if (bytes[stream] > maxBuffer) {
          const overflow = new RangeError(`${stream} maxBuffer length exceeded`);
          failure ??= Object.assign(overflow, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
          stop();
        }
      });
    }
    child.on("error", (caught) => {
      failure ??= caught;
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null, null);
    });
    child.once("close", settle);
    const permit = child.stdio[3];
    const execError = child.stdio[4];
    if (execError instanceof Readable) {
      execError.once("data", (err: Buffer) => {
        const errno = -err.readUInt8(0);
        const code = getSystemErrorName(errno);
        // i18n-exempt: matches Node's machine-readable syscall field on direct spawn errors.
        const syscall = `spawn ${file}`;
        failure ??= Object.assign(new Error(`${syscall} ${code}`), {
          errno,
          code,
          syscall,
          path: file,
          spawnargs: args,
        });
      });
    }
    if (child.pid === undefined) return;
    try {
      if (launchGate && permit instanceof Writable) {
        // A late acknowledgement can write into a pipe that a dying gate has closed.
        // Its real exit, signal or exec error is more useful than that write error.
        permit.on("error", (error) => {
          permitFailure = error;
        });
        launchGate.register(child.pid, ownGroup, () => {
          if (killed || settled) return;
          startExecutionTimer();
          permit.end("1");
        });
      } else options.onStart?.(child.pid, ownGroup);
    } catch (caught) {
      stop(caught instanceof Error ? caught : new Error(String(caught)));
    }
  });
}
