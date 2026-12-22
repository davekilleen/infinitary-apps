import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGitProcess } from "./gitProcess";

/**
 * The limit on how long a git may write nothing, and what is kept of the
 * progress it writes (outside issue #1899: a first clone of a large project
 * on a slow link). A node program stands in for git, so the test says when
 * each line arrives.
 */

const children = vi.hoisted(() => [] as unknown[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      const child = real.spawn(...args);
      children.push(child);
      return child;
    },
  };
});

/** A git that redraws its progress line once for each line it is sent. */
const REDRAWS_WHEN_TOLD = `process.stdin.on("data", () => process.stderr.write("Receiving objects:  50% (1/2)\\r"));`;

function run(script: string, limits: { stallMs: number; maxBuffer?: number }) {
  const ran = runGitProcess(process.execPath, ["-e", script], {
    env: process.env,
    maxBuffer: 1024 * 1024,
    ...limits,
  });
  ran.catch(() => {});
  return {
    ran,
    child: children.at(-1) as ReturnType<typeof spawn> as ChildProcessWithoutNullStreams,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a git watched for stalling", () => {
  it("goes on past the limit for as long as it keeps writing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { ran, child } = run(REDRAWS_WHEN_TOLD, { stallMs: 1_000 });
    for (let line = 0; line < 5; line += 1) {
      const arrived = once(child.stderr, "data");
      child.stdin.write("more\n");
      await arrived;
      await vi.advanceTimersByTimeAsync(800);
    }
    child.stdin.end();
    await expect(ran).resolves.toBe("");
  });

  it("is stopped once it has written nothing for the limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { ran, child } = run(REDRAWS_WHEN_TOLD, { stallMs: 1_000 });
    const arrived = once(child.stderr, "data");
    child.stdin.write("more\n");
    await arrived;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(ran).rejects.toMatchObject({ killed: true });
  });

  // Redraws counted toward the output limit would fail a long, healthy download.
  it("keeps finished lines and git's error, and counts no redraw toward its output limit", async () => {
    const script = `
      const write = (text) => new Promise((done) => process.stderr.write(text, () => setTimeout(done, 20)));
      (async () => {
        await write("remote: Total 2\\r");
        await write("\\nReceiving objects:   1%\\r".concat("Receiving objects:  50%\\r".repeat(500)));
        await write("Receiving objects: 100%, done.\\nResolving deltas:  10%\\r");
        await write("fatal: early EOF\\n");
        process.exitCode = 128;
      })();`;
    await expect(run(script, { stallMs: 60_000, maxBuffer: 256 }).ran).rejects.toMatchObject({
      code: 128,
      stderr: "remote: Total 2\r\nReceiving objects: 100%, done.\nfatal: early EOF\n",
    });
  });
});
