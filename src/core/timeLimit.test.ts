/**
 * What counts as a passed time limit (`passedTimeLimit`), read from the errors
 * the app's own process runner and signals leave. Intent: a start stopped by a
 * time limit is tried again by itself, and one that failed for any other
 * reason is not (docs/task-graph.md, "A start that passed a time limit").
 */
import { describe, expect, it } from "vitest";
import { passedTimeLimit } from "./timeLimit";
import { runGitProcess } from "./workspace/gitProcess";

/** The error a real program run through the app's runner ends with. */
const failed = (script: string, options: { timeoutMs?: number; signal?: AbortSignal }) =>
  runGitProcess(process.execPath, ["-e", script], {
    env: {},
    maxBuffer: 1024,
    ...options,
  }).then(
    () => {
      throw new Error("The program was meant to fail.");
    },
    (caught: unknown) => caught,
  );

const WAITS = "setInterval(() => {}, 1000)";

describe("a passed time limit", () => {
  it("is read from a program its own limit stopped, and from the error that wraps it", async () => {
    const caught = await failed(WAITS, { timeoutMs: 50 });
    expect(passedTimeLimit(caught)).toBe(true);
    expect(passedTimeLimit(new Error("Git did not answer.", { cause: caught }))).toBe(true);
  });

  it("is read from a program a signal's limit stopped", async () => {
    expect(passedTimeLimit(await failed(WAITS, { signal: AbortSignal.timeout(50) }))).toBe(true);
  });

  it("is not read from a stop someone asked for, a program that failed, or words that name one", async () => {
    expect(passedTimeLimit(await failed(WAITS, { signal: AbortSignal.abort() }))).toBe(false);
    expect(passedTimeLimit(await failed("process.exit(128)", { timeoutMs: 60_000 }))).toBe(false);
    expect(passedTimeLimit(new Error("fatal: the operation timed out"))).toBe(false);
  });
});
