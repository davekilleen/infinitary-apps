import { spawn } from "node:child_process";
import { hostPlatform } from "../platform";

/**
 * One git process the host runs (`git.ts`), and its output: the whole of
 * stdout, at most `maxBuffer` bytes a stream. A failure carries `stdout`,
 * `stderr`, `cmd`, the exit `code`, the `signal` that ended it and
 * `killed` once a time limit stopped it, as `execFile`'s did, whether on
 * its whole run or (`stallMs`) on how long it may write nothing; an abort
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
 */
export function runGitProcess(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeoutMs?: number;
    stallMs?: number;
    input?: string;
    signal?: AbortSignal;
    ownGroup?: boolean;
  },
): Promise<string> {
  const { maxBuffer, timeoutMs, stallMs, signal } = options;
  const cmd = [file, ...args].join(" ");
  const limited = Boolean(timeoutMs) || Boolean(stallMs) || signal !== undefined;
  const ownGroup = (options.ownGroup || limited) && hostPlatform() !== "win32";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(abortError(signal), { cmd, stdout: "", stderr: "" }));
      return;
    }
    const child = spawn(file, args, { env: options.env, detached: ownGroup });
    if (options.input !== undefined) {
      // A git that ended before it read all of it breaks the pipe; its exit says why.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    // A run watched for stalling asks git for progress, which redraws one
    // line with `\r`. A redraw is dropped as it arrives: kept, a long
    // download's would fill `maxBuffer` and bury git's own error past where
    // a failure's message is cut.
    const redraws = stallMs ? redrawDropper(maxBuffer) : undefined;
    let failure: Error | undefined;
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
    const timer = timeoutMs ? setTimeout(() => stop(), timeoutMs) : undefined;
    const stallTimer = stallMs ? setTimeout(() => stop(), stallMs) : undefined;
    const onAbort = () => stop(signal ? abortError(signal) : undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (code: number | null, ended: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (stallTimer) clearTimeout(stallTimer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(output.stdout).toString("utf8");
      const stderr = (redraws?.end() ?? Buffer.concat(output.stderr)).toString("utf8");
      if (!failure && code === 0 && ended === null) {
        resolve(stdout);
        return;
      }
      const error =
        failure ??
        Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
          code,
          killed,
          signal: ended,
        });
      reject(Object.assign(error, { cmd, stdout, stderr }));
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        stallTimer?.refresh();
        if (stream === "stderr" && redraws) bytes.stderr = redraws.add(chunk);
        else {
          const room = maxBuffer - bytes[stream];
          bytes[stream] += chunk.length;
          output[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
        }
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
  });
}

/**
 * Keeps what a terminal would still show of a stream: a `\r` with no `\n`
 * after it starts the line over. Each byte is read once, and a `\r\n` split
 * between two chunks still ends its line. Bytes are copied into one buffer of
 * at most `max`, since a slice kept from a chunk holds the whole chunk in
 * memory. `add` answers how long the finished lines and the open one are,
 * which can pass `max`, and `end` answers what is held.
 */
function redrawDropper(max: number) {
  let store = Buffer.alloc(0);
  let length = 0;
  /** Where the open line starts: a redraw cuts back to here. */
  let lineStart = 0;
  /** The open line ends in a `\r` whose next byte has not arrived. */
  let returned = false;
  const hold = (chunk: Buffer, from: number, to: number) => {
    const fits = Math.min(to - from, max - length);
    if (fits > 0) {
      if (length + fits > store.length) {
        const grown = Buffer.alloc(Math.min(max, Math.max(store.length * 2, length + fits)));
        store.copy(grown, 0, 0, length);
        store = grown;
      }
      chunk.copy(store, length, from, from + fits);
    }
    length += to - from;
  };
  return {
    add(chunk: Buffer): number {
      if (returned && chunk[0] !== 0x0a) length = lineStart;
      returned = false;
      let start = 0;
      for (let at = 0; at < chunk.length; at += 1) {
        if (chunk[at] === 0x0a) {
          hold(chunk, start, at + 1);
          lineStart = length;
          start = at + 1;
        } else if (chunk[at] === 0x0d) {
          if (at + 1 === chunk.length) returned = true;
          else if (chunk[at + 1] !== 0x0a) {
            length = lineStart;
            start = at + 1;
          }
        }
      }
      hold(chunk, start, chunk.length);
      return length;
    },
    end(): Buffer {
      return store.subarray(0, Math.min(returned ? lineStart : length, max));
    },
  };
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}
