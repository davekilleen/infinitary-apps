import { spawn } from "node:child_process";
import { getSystemErrorName } from "node:util";
import { Worker } from "node:worker_threads";
import { hostEnv } from "./hostEnv";

/**
 * The thread that runs the programs the app starts often and reads to their
 * end: its own gits (`workspace/gitProcess.ts`), lsof
 * (`placed/openFiles.ts`) and its regular readings of a Mac, such as sysctl
 * and ps. None of their starts, output or ends costs the main thread more
 * than one message each way.
 *
 * What it is for is the end. On a Mac the kernel tells Node that a child is
 * exiting a moment before the child can be collected, and Node's event loop
 * (libuv's `uv__wait_children`) then collects it with a `waitpid` that
 * blocks until it can. On a busy Mac that moment lasted over half a second,
 * with the window frozen for all of it (INF-19722). A child is collected by
 * the thread that started it, so here only this thread waits.
 *
 * - Every program handed over is answered once, with its own end. When the
 *   thread itself ends, the programs it had not answered fail and the next
 *   one starts a new thread; none is run twice.
 * - Programs are stopped by the thread, which alone knows whether one was
 *   already collected, so a stop never reaches a stranger's process number.
 * - A program that talks both ways while it runs, or whose process number
 *   its caller needs at once, does not fit here and stays with its caller
 *   (docs/freeze-recorder.md, "Waiting to collect an ended program").
 */

/** A program to run to its end. */
export type Program = {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  /** The most bytes kept of each of stdout and stderr; more stops the program. */
  maxBuffer: number;
  /** What it reads on its standard input. */
  input?: string;
  /** Leads a process group of its own, which a stop then ends whole. */
  ownGroup?: boolean;
};

/** How a program ended, and what it wrote. */
export type ProgramEnd = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Whether its caller's stop reached it while it ran. */
  stopped: boolean;
  /** The stream that went past `maxBuffer`, which stopped it. */
  over?: "stdout" | "stderr";
  /** Why it could not start, or that the thread ended before it did. */
  error?: Error;
};

export type ProgramRun = {
  /** Its end, a failed one included: this never rejects. */
  ended: Promise<ProgramEnd>;
  /** Ends it with SIGTERM; nothing once it ended or was stopped. */
  stop(): void;
};

/** `gate` is the program that waits to become this one (`startProgramInline`). */
type Order = Program & { id: number; gate?: string };
/**
 * An error crosses threads without its own fields, such as `code`, so they go beside it.
 * `refused` is the system's error number for a gate that could not become its program.
 */
type Answer = ProgramEnd & { id: number; facts?: object; refused?: number };

type Programs = {
  /** Starts it and answers its process number, or undefined when it could not start. */
  run(order: Order): number | undefined;
  stop(id: number): void;
  /** Lets a gate become its program; false once that program ended or was stopped. */
  permit(id: number): boolean;
};

/**
 * The thread's code, as plain JavaScript a worker thread evaluates
 * (`new Worker(..., { eval: true })`), as `src/core/helper/outboxWriter.ts`
 * keeps its writer: the app's main bundle has no built file of its own for a
 * thread.
 */
const CORE = `
function programs(spawn, answer) {
  const running = new Map();
  const held = new Map();
  function run(order) {
    const written = { stdout: [], stderr: [] };
    const bytes = { stdout: 0, stderr: 0 };
    let child;
    let over;
    let refused;
    let unpermitted;
    let ending = false;
    let stopped = false;
    let answered = false;
    function settle(code, signal, error) {
      if (answered) return;
      answered = true;
      running.delete(order.id);
      held.delete(order.id);
      const text = (stream) => Buffer.concat(written[stream]).toString("utf8");
      const end = { id: order.id, stdout: text("stdout"), stderr: text("stderr"), code, signal, stopped };
      if (over) end.over = over;
      if (refused) end.refused = refused;
      if (error) Object.assign(end, { error, facts: { ...error } });
      answer(end);
    }
    // A start refused for want of file descriptors leaves no pipes at all.
    function letGo() {
      for (const stream of ["stdout", "stderr"]) if (child[stream]) child[stream].destroy();
    }
    function end() {
      if (ending || child.exitCode !== null || child.signalCode !== null) return false;
      ending = true;
      // Programs it started hold these pipes too: the run ends when it does.
      letGo();
      try {
        if (order.ownGroup && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      return true;
    }
    try {
      child = spawn(order.gate || order.file, order.gate ? [order.file, ...order.args] : order.args, {
        env: order.env,
        detached: order.ownGroup === true,
        stdio: Array(order.gate ? 5 : 3).fill("pipe"),
      });
    } catch (error) {
      settle(null, null, error);
      return undefined;
    }
    running.set(order.id, () => {
      if (end()) stopped = true;
    });
    child.on("error", (error) => {
      letGo();
      settle(null, null, error);
    });
    // A permission can reach a gate that is already ending. How the gate
    // ended says more than the broken pipe, which counts only without that.
    child.once("close", (code, signal) =>
      settle(code, signal, code === null && signal === null ? unpermitted : undefined));
    if (order.gate && child.stdio) {
      const permission = child.stdio[3];
      const execError = child.stdio[4];
      permission.on("error", (error) => { unpermitted = error; });
      execError.on("error", () => {});
      execError.once("data", (error) => { refused = error.readUInt8(0); });
      held.set(order.id, () => {
        if (ending || answered) return false;
        permission.end("1");
        return true;
      });
    }
    if (order.input !== undefined && child.stdin) {
      // A program that ended before it read all of it breaks the pipe; its exit says why.
      child.stdin.on("error", () => {});
      child.stdin.end(order.input);
    }
    for (const stream of ["stdout", "stderr"]) {
      if (!child[stream]) continue;
      // Unheard, a pipe that fails would end this thread and every program's run with it.
      child[stream].on("error", () => {});
      child[stream].on("data", (chunk) => {
        const room = order.maxBuffer - bytes[stream];
        bytes[stream] += chunk.length;
        written[stream].push(chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk);
        if (bytes[stream] > order.maxBuffer) {
          over = over || stream;
          end();
        }
      });
    }
    return child.pid;
  }
  function stop(id) {
    const ask = running.get(id);
    if (ask) ask();
  }
  function permit(id) {
    const allow = held.get(id);
    held.delete(id);
    return allow ? allow() : false;
  }
  return { run, stop, permit };
}
`;

const THREAD = `
const { parentPort } = require("node:worker_threads");
const running = programs(require("node:child_process").spawn, (end) => parentPort.postMessage(end));
parentPort.on("message", (order) => {
  if (order.stop) running.stop(order.id);
  else running.run(order);
});
`;

function received({ id: _id, facts, refused: _refused, ...end }: Answer): ProgramEnd {
  if (end.error && facts) Object.assign(end.error, facts);
  return end;
}

/**
 * Runs a program on the calling thread, for a caller that must act on its
 * process number before anything else happens. Its end is then waited for
 * here, as this file's opening says, so nothing that runs often on a Mac's
 * main thread belongs here.
 *
 * With a `gate` (scripts/git-start-gate.c), the process is that gate's until
 * `permit`, and then becomes the program under the same number; the gate ends
 * by itself when this process ends first. A program the gate cannot become
 * ends with the error its own start would have given.
 */
export function startProgramInline(
  program: Program & { gate?: string },
): ProgramRun & { pid: number | undefined; permit: () => boolean } {
  // i18n-exempt: the thread's own source, which no person reads
  const make = new Function(`${CORE}\nreturn programs;`)() as (
    start: typeof spawn,
    answer: (end: Answer) => void,
  ) => Programs;
  let settle: (end: ProgramEnd) => void;
  const ended = new Promise<ProgramEnd>((resolve) => {
    settle = resolve;
  });
  const running = make(spawn, (answer) => {
    const end = received(answer);
    if (answer.refused) end.error ??= startRefused(program, answer.refused);
    settle(end);
  });
  const pid = running.run({ ...program, id: 0 });
  return { pid, ended, stop: () => running.stop(0), permit: () => running.permit(0) };
}

/** Node's own error for a program that could not start. */
function startRefused({ file, args }: Program, error: number): Error {
  const errno = -error;
  const code = getSystemErrorName(errno);
  // i18n-exempt: matches Node's machine-readable syscall field on its own spawn errors.
  const syscall = `spawn ${file}`;
  const facts = { errno, code, syscall, path: file, spawnargs: args };
  return Object.assign(new Error(`${syscall} ${code}`), facts);
}

/** One thread that runs programs; the app keeps a single one (`startProgram`). */
export class ProgramThread {
  private readonly thread: Worker;
  private readonly waiting = new Map<number, (end: ProgramEnd) => void>();
  private nextId = 1;
  private failure: Error | undefined;

  /** `ended` hears once that this thread takes no more programs. */
  constructor(ended: () => void) {
    this.thread = new Worker(`${CORE}\n${THREAD}`, { eval: true, env: hostEnv() });
    this.thread.on("message", (answer: Answer) => {
      const settle = this.waiting.get(answer.id);
      if (!settle) return;
      this.waiting.delete(answer.id);
      if (this.waiting.size === 0) this.thread.unref();
      settle(received(answer));
    });
    this.thread.on("error", (error) => {
      this.failure = error;
      ended();
    });
    // Node delivers what the thread still sent before this, so a program
    // that was answered in time keeps its answer.
    this.thread.on("exit", (code) => {
      ended();
      // i18n-exempt: a developer log line.
      const error = new Error(`the programs' thread ended (${code})`, { cause: this.failure });
      const lost = { stdout: "", stderr: "", code: null, signal: null, stopped: false, error };
      for (const settle of this.waiting.values()) settle({ ...lost });
      this.waiting.clear();
    });
    // A program still running keeps the process alive until it is answered,
    // and an idle thread keeps none alive. After the listeners: adding a
    // worker's first "message" listener refs it again in Node.
    this.thread.unref();
  }

  start(program: Program): ProgramRun {
    const id = this.nextId++;
    const ended = new Promise<ProgramEnd>((settle) => {
      this.thread.postMessage({ ...program, env: { ...program.env }, id });
      this.waiting.set(id, settle);
      if (this.waiting.size === 1) this.thread.ref();
    });
    return { ended, stop: () => this.thread.postMessage({ stop: true, id }) };
  }
}

let current: ProgramThread | undefined;

/** Runs a program on the programs' thread, started with the first one. */
export function startProgram(program: Program): ProgramRun {
  if (!current) {
    const started: ProgramThread = new ProgramThread(() => {
      if (current === started) current = undefined;
    });
    current = started;
  }
  return current.start(program);
}

/**
 * Runs a program on the programs' thread and answers its end, or null once
 * `timeoutMs` passed. The limit stops the program and answers without it,
 * since one stuck in the kernel, as lsof can be on a dead mount, may not end
 * when stopped. It is an `AbortSignal.timeout`, so a unit test reading
 * through it counts it on its load clock (`requestDeadlinesOnLoadClock`) and
 * a loaded computer does not fail it.
 */
export function programEnd(program: Program, timeoutMs: number): Promise<ProgramEnd | null> {
  const run = startProgram(program);
  const limit = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    const late = () => {
      run.stop();
      resolve(null);
    };
    limit.addEventListener("abort", late, { once: true });
    void run.ended.then((end) => {
      limit.removeEventListener("abort", late);
      resolve(end);
    });
  });
}

/** What a program printed; rejects with its `programFailure`. */
export async function programOutput(program: Program, timeoutMs: number): Promise<string> {
  const end = await programEnd(program, timeoutMs);
  if (end?.code !== 0 || end.over) throw programFailure(program.file, end);
  return end.stdout;
}

/**
 * Why a program gave no answer, a null `end` being its time limit, with the
 * `code` and `signal` Node's `execFile` puts on its error, so one reader
 * names either (`placed/execFailure.ts`).
 */
export function programFailure(file: string, end: ProgramEnd | null): Error {
  const facts = !end
    ? { code: "ABORT_ERR" }
    : end.over
      ? { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }
      : end.error
        ? { ...end.error }
        : { code: end.code, signal: end.signal };
  // i18n-exempt: a reason no person reads; every reader treats a failed reading as unknown.
  return Object.assign(new Error(`${file} failed`, { cause: end?.error }), facts);
}
