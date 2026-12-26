import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { git } from "./git";

// This file is not about the utility-QoS clamp, so its git runs at this
// run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

describe("a git its time limit stopped", () => {
  /** Any time limit: the test's own clock reaches it. */
  const timeoutMs = 5_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  // The bug this guards: the limit's stop cuts a git's output off, and one
  // that had ended cleanly before a busy main thread reached its limit then
  // read as a git that said nothing. A crew conversation's commit-name read
  // takes "none saved" from an empty answer, and must never name another.
  it("is never read as an answer, though it had ended cleanly by then", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = git(scratchDir("infinitary-repo-"), ["version"], { timeoutMs });
    run.catch(() => {});
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    // The main thread is busy while git ends, so it reaches the limit before git's end.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    vi.advanceTimersByTime(timeoutMs);

    await expect(run).rejects.toMatchObject({ killed: true });
  });
});
