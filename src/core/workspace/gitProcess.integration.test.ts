import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostEnv } from "../hostEnv";
import * as programThread from "../programThread";
import { runGitProcess } from "./gitProcess";

describe("a Git read at its deadline", () => {
  const timeoutMs = 5_000;
  const version = () =>
    runGitProcess("git", ["--version"], { env: hostEnv(), maxBuffer: 64 * 1024, timeoutMs });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // The program thread can collect all the output even if the caller's deadline runs first.
  it("keeps the full answer when Git finished before the stop reached it", async () => {
    const start = programThread.startProgram;
    let stopRequested = false;
    vi.spyOn(programThread, "startProgram").mockImplementation((program) => {
      const run = start(program);
      return {
        ended: run.ended.then((end) => {
          vi.advanceTimersByTime(timeoutMs);
          return end;
        }),
        stop: () => {
          stopRequested = true;
          run.stop();
        },
      };
    });

    await expect(version()).resolves.toMatch(/^git version \S+\s*$/);
    expect(stopRequested).toBe(true);
  });

  // An empty answer would tell the commit-name reader that there was no saved setting.
  it("rejects a stopped read even if Git exits successfully after the stop", async () => {
    const end = Promise.withResolvers<programThread.ProgramEnd>();
    vi.spyOn(programThread, "startProgram").mockReturnValue({
      ended: end.promise,
      stop: () => {
        end.resolve({ stdout: "", stderr: "", code: 0, signal: null, stopped: true });
      },
    });

    const read = version();
    const rejected = expect(read).rejects.toMatchObject({ killed: true, code: 0 });
    vi.advanceTimersByTime(timeoutMs);
    await rejected;
  });
});
