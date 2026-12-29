import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostEnv } from "../hostEnv";
import { GitTookTooLong, runGitProcess } from "./gitProcess";

/**
 * The limit on how long a git may write nothing, and what is kept of the
 * progress it writes (outside issue #1899: a first clone of a large project
 * on a slow link). A stand-in takes git's place, so the test says when each
 * chunk arrives and where it is cut.
 */

const children = vi.hoisted(() => [] as ReturnType<typeof standIn>[]);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => {
    const child = standIn();
    children.push(child);
    return child;
  },
}));

/** With no `pid`, the runner stops it through `kill`, never by signalling a real process group. */
function standIn() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      return true;
    }),
  });
  return child;
}

function run(limits: { stallMs: number; maxBuffer?: number }) {
  const ran = runGitProcess("git", ["fetch"], {
    env: hostEnv(),
    maxBuffer: 1024 * 1024,
    // Asking for the PID runs the same program code on the test thread,
    // where the stand-in and the test's clock can reach it.
    onStart: () => {},
    ...limits,
  });
  ran.catch(() => {});
  const child = children.at(-1);
  if (!child) throw new Error("git was not started");
  const writes = (text: string, stream: "stdout" | "stderr" = "stderr") =>
    child[stream].emit("data", Buffer.from(text));
  const ends = (code: number) => child.emit("close", code, null);
  return { ran, child, writes, ends };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a git watched for stalling", () => {
  it.each([
    { stream: "stdout", progress: "From origin\n", output: "From origin\n".repeat(5) },
    { stream: "stderr", progress: "Receiving objects:  50% (1/2)\r", output: "" },
  ] as const)("keeps going past the limit while $stream receives output", async (example) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] });
    const git = run({ stallMs: 1_000 });
    for (let line = 0; line < 5; line += 1) {
      git.writes(example.progress, example.stream);
      await vi.advanceTimersByTimeAsync(800);
    }
    expect(git.child.kill).not.toHaveBeenCalled();
    git.ends(0);
    await expect(git.ran).resolves.toBe(example.output);
  });

  it("waits for the next poll when the silence reaches the limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] });
    const git = run({ stallMs: 1_000 });
    vi.advanceTimersByTime(1_000);
    git.writes("Receiving objects:  50% (1/2)\r");
    await vi.advanceTimersByTimeAsync(999);
    expect(git.child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(git.child.kill).toHaveBeenCalledWith("SIGTERM");
    await expect(git.ran).rejects.toBeInstanceOf(GitTookTooLong);
  });

  // Redraws counted toward the output limit would fail a long, healthy download.
  it("keeps finished lines and git's error, and counts no redraw toward its output limit", async () => {
    const git = run({ stallMs: 60_000, maxBuffer: 256 });
    git.writes("remote: Total 2\r");
    git.writes(`\nReceiving objects:   1%\r${"Receiving objects:  50%\r".repeat(500)}`);
    git.writes("Receiving objects: 100%, done.\nResolving deltas:  10%\r");
    git.writes("fatal: early EOF\n");
    git.ends(128);
    await expect(git.ran).rejects.toMatchObject({
      code: 128,
      stderr: "remote: Total 2\r\nReceiving objects: 100%, done.\nfatal: early EOF\n",
    });
  });

  // A pipe may cut one line into any number of pieces.
  it("keeps a line that arrives in very many pieces", async () => {
    const git = run({ stallMs: 60_000 });
    for (let piece = 0; piece < 200_000; piece += 1) git.writes("x");
    git.writes("\n");
    git.ends(128);
    await expect(git.ran).rejects.toMatchObject({ stderr: `${"x".repeat(200_000)}\n` });
  });

  it("still stops at its output limit for lines git finishes", async () => {
    const git = run({ stallMs: 60_000, maxBuffer: 16 });
    git.writes("warning: one\nwarning: two\n");
    await expect(git.ran).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      stderr: "warning: one\nwar",
    });
  });
});
