import { fork } from "node:child_process";
import { existsSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { bundleGitHelper } from "../../../tests/helpers/gitHelperBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { HostChildSpawner } from "../host";
import { hostEnv } from "../hostEnv";
import { forkChildProcess } from "../sql/forkChildProcess";
import {
  GitHelper,
  type GitHelperChildMessage,
  type GitRun,
  GitTookTooLong,
  HELPER_RESTART_MS,
} from "./gitHelper";
import { adoptGitHelper, runGitDirectly, runGitProcess } from "./gitProcess";

/**
 * On Linux one small long-lived process starts the app's gits, and each keeps
 * the output limit, time limit, abort and process group stop it has when
 * started directly. The real entry runs under Node's `fork` and starts real git.
 */

let entry = "";
let gate: string | undefined;
const gitHelperSpawner = () => forkChildProcess(entry, gate ? [gate] : []);
let repo = "";
beforeAll(async () => {
  ({ entry, gate } = await bundleGitHelper());
  repo = scratchDir("infinitary-helped-repo-");
  await runGitProcess("git", ["init", "--quiet", repo], { env: hostEnv(), maxBuffer: 1024 });
});

const limits = (extra: Partial<GitRun> = {}): GitRun => ({
  env: hostEnv({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }),
  maxBuffer: 1024 * 1024,
  ...extra,
});

/** A project host that accepts and never answers, so only the end of git's own helpers closes its connection. */
async function stalledHost() {
  const connections: Socket[] = [];
  let reached: (connection: Socket) => void = () => {};
  const connected = new Promise<Socket>((resolve) => {
    reached = resolve;
  });
  const server = createServer((connection) => {
    connection.resume();
    connection.on("error", () => {});
    connections.push(connection);
    reached(connection);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    args: ["ls-remote", "--", `http://127.0.0.1:${port}/project.git`, "HEAD"],
    signedInArgs: ["ls-remote", "--", `http://me:hidden@127.0.0.1:${port}/project.git`, "HEAD"],
    connected,
    close: async () => {
      for (const connection of connections) connection.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const closed = (connection: Socket) =>
  new Promise<void>((resolve) => connection.once("close", () => resolve()));

describe("the git helper", () => {
  let clock = 0;
  let helper: GitHelper;

  /** Runs one git in the helper, and fails when no helper is ready to take it. */
  const helped = (args: readonly string[], run = limits(), signal?: AbortSignal, file = "git") => {
    const running = helper.run(file, args, run, signal);
    if (!running) throw new Error("no git helper was ready");
    return running;
  };
  const untilReady = () =>
    vi.waitFor(async () => expect(await helped(["--version"])).toMatch(/^git version /));

  beforeEach(async () => {
    clock = 0;
    helper = new GitHelper(gitHelperSpawner(), () => clock);
    await untilReady();
  });
  afterEach(() => helper.dispose());

  it("hands git its input and answers with all it printed", async () => {
    const hash = await helped(["hash-object", "--stdin"], limits({ input: "hello\n" }));
    // Git's own id for the six bytes "hello\n".
    expect(hash).toBe("ce013625030ba8dba906f756967f9e9ca394464a\n");
  });

  it("fails as a git started directly does: its exit, its words and its command", async () => {
    await expect(helped(["-C", repo, "rev-parse", "--verify", "gone"])).rejects.toMatchObject({
      message: `Command failed: git -C ${repo} rev-parse --verify gone\nfatal: Needed a single revision\n`,
      code: 128,
      killed: false,
      signal: null,
      cmd: `git -C ${repo} rev-parse --verify gone`,
      stdout: "",
      stderr: "fatal: Needed a single revision\n",
    });
    await expect(helped([], limits(), undefined, "no-such-git")).rejects.toMatchObject({
      code: "ENOENT",
      syscall: "spawn no-such-git",
      cmd: "no-such-git",
    });
  });

  it("stops a git at its output limit and hands back what fitted", async () => {
    const run = helped(["--version"], limits({ maxBuffer: 11 }));
    await expect(run).rejects.toBeInstanceOf(RangeError);
    await expect(run).rejects.toMatchObject({
      message: "stdout maxBuffer length exceeded",
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      stdout: "git version",
    });
  });

  it("stops a git at its time limit", async () => {
    // It waits on its input, which stays open, so only the limit ends it.
    const waiting = ["-C", repo, "cat-file", "--batch"];
    await expect(helped(waiting, limits({ timeoutMs: 50 }))).rejects.toMatchObject({
      killed: true,
    });
    await expect(helped(waiting, limits({ limitMs: 50 }))).rejects.toBeInstanceOf(GitTookTooLong);
  });

  it("stops an aborted git with the programs it started, for the caller's own reason", async () => {
    const host = await stalledHost();
    try {
      const controller = new AbortController();
      const run = helped(host.args, limits(), controller.signal);
      const gone = closed(await host.connected);
      const reason = new Error("the captain moved on");
      controller.abort(reason);
      await expect(run).rejects.toMatchObject({
        name: "AbortError",
        code: "ABORT_ERR",
        cause: reason,
      });
      await gone;
    } finally {
      await host.close();
    }
  });

  it("outlives the terminal's Ctrl-C and hangup, which reach every process of the app", async () => {
    const { pid } = helper;
    if (pid === undefined) throw new Error("the helper has no process");
    process.kill(pid, "SIGINT");
    process.kill(pid, "SIGHUP");
    await helped(["--version"]);
    await helped(["--version"]);
    expect(helper.pid).toBe(pid);
  });

  it.skipIf(process.platform !== "linux")(
    "cannot start Git before the app learns the PID",
    async () => {
      const host = await stalledHost();
      const spawner = gitHelperSpawner();
      const unrecorded = deferred<number>();
      let holdRegistration = false;
      const gated = new GitHelper({
        spawn: () => {
          const child = spawner.spawn();
          return {
            ...child,
            onMessage: (listener) =>
              child.onMessage((raw) => {
                const message = raw as GitHelperChildMessage;
                if (message.type === "started" && holdRegistration) unrecorded.resolve(message.pid);
                else listener(message);
              }),
          };
        },
      });
      try {
        await vi.waitFor(async () =>
          expect(await gated.run("git", ["--version"], limits(), undefined)).toMatch(
            /^git version /,
          ),
        );
        holdRegistration = true;
        const run = gated.run("git", host.args, limits({ timeoutMs: 600_000 }), undefined);
        const failed = expect(run).rejects.toMatchObject({ signal: "SIGTERM" });
        const pid = await unrecorded.promise;
        const executable = readlinkSync(`/proc/${pid}/exe`);
        if (gated.pid === undefined) throw new Error("the helper has no process");
        process.kill(gated.pid, "SIGKILL");
        await failed;
        expect(executable).toBe(gate);
        await vi.waitFor(() => expect(() => readlinkSync(`/proc/${pid}/exe`)).toThrow());
      } finally {
        gated.dispose();
        await host.close();
      }
    },
  );

  it("stops and fails what ran when it ends, and starts again only after a while", async () => {
    const host = await stalledHost();
    try {
      const { pid } = helper;
      if (pid === undefined) throw new Error("the helper has no process");
      const run = helped(host.signedInArgs, limits({ timeoutMs: 600_000 }));
      const failed = expect(run).rejects.toMatchObject({
        killed: false,
        signal: "SIGTERM",
        // A failure is logged and kept, so it never carries the address's sign-in.
        cmd: expect.not.stringContaining("hidden"),
        message: expect.not.stringContaining("hidden"),
      });
      const gone = closed(await host.connected);
      process.kill(pid, "SIGKILL");
      await failed;
      await gone;

      clock = HELPER_RESTART_MS - 1;
      expect(helper.run("git", ["--version"], limits(), undefined)).toBeUndefined();
      expect(helper.pid).toBeUndefined();
      clock = HELPER_RESTART_MS;
      expect(helper.run("git", ["--version"], limits(), undefined)).toBeUndefined();
      await untilReady();
      expect(helper.pid).not.toBe(pid);
    } finally {
      await host.close();
    }
  });
});

it.skipIf(process.platform !== "linux")(
  "reports a home-move git's process number synchronously even with a ready helper",
  async () => {
    const spawner = gitHelperSpawner();
    const ready = deferred<void>();
    const release = adoptGitHelper({
      spawn: () => {
        const child = spawner.spawn();
        return {
          ...child,
          onMessage: (listener) =>
            child.onMessage((message) => {
              listener(message);
              if ((message as { type?: string }).type === "ready") ready.resolve();
            }),
        };
      },
    });
    try {
      await runGitProcess("git", ["--version"], limits());
      await ready.promise;
      let pid: number | undefined;
      const copying = runGitProcess("git", ["-C", repo, "rev-parse", "--git-dir"], {
        ...limits({ ownGroup: true }),
        onStart: (started) => {
          pid = started;
        },
      });
      const recorded = pid;
      expect(await copying).toBe(".git\n");
      expect(recorded).toBeGreaterThan(0);
    } finally {
      release();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "hands a git none of the descriptors its own process holds",
  async () => {
    const scratch = scratchDir("infinitary-git-helper-descriptors-");
    const held = join(scratch, "held.log");
    const opener = join(scratch, "opener.cjs");
    writeFileSync(held, "");
    // Opened as Chromium opens its own in a utility process: not told to close as a program takes over.
    const koffi = JSON.stringify(createRequire(import.meta.url).resolve("koffi"));
    const open = `require(${koffi}).load("libc.so.6").func("int open(const char *path, int flags)")`;
    writeFileSync(opener, `${open}(${JSON.stringify(held)}, 2);`);
    const ready = deferred<void>();
    const helper = new GitHelper({
      spawn: () => {
        const child = fork(entry, gate ? [gate] : [], {
          execArgv: ["--require", opener],
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        });
        return {
          pid: child.pid,
          postMessage: (message) => void child.send(message as object),
          onMessage: (listener) =>
            void child.on("message", (message) => {
              listener(message);
              if ((message as { type?: string }).type === "ready") ready.resolve();
            }),
          onExit: (listener) => void child.once("exit", listener),
          kill: () => void child.kill(),
        };
      },
    });
    try {
      expect(helper.run("git", ["--version"], limits(), undefined)).toBeUndefined();
      await ready.promise;
      const own = `/proc/${helper.pid}/fd`;
      expect(readdirSync(own).map((fd) => readlinkSync(join(own, fd)))).toContain(held);
      const listed = await helper.run("ls", ["-l", "/proc/self/fd"], limits(), undefined);
      expect(listed).toContain("0 -> ");
      expect(listed).not.toContain(held);
    } finally {
      helper.dispose();
    }
  },
);

describe.skipIf(process.platform !== "linux")("a Git launch waiting for registration", () => {
  it.each(["timeoutMs", "limitMs"])(
    "preserves Git's %s while registration waits",
    async (limit) => {
      if (!gate) throw new Error("the Linux test gate did not build");
      const waitMs = 50;
      const admitted = deferred<() => void>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const run = runGitDirectly("git", ["-C", repo, "rev-parse", "--git-dir"], {
          ...limits({ [limit]: waitMs }),
          launchGate: {
            file: gate,
            register: (_pid, _ownGroup, permit) => admitted.resolve(permit),
          },
        });
        const owned = run.then(
          (stdout) => ({ stdout }),
          (error: unknown) => ({ error }),
        );
        const permit = await admitted.promise;
        await vi.advanceTimersByTimeAsync(waitMs * 2);
        permit();
        expect(await owned).toEqual({ stdout: ".git\n" });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reports the gate's signal rather than an acknowledgement to its closed pipe", async () => {
    const scratch = scratchDir("infinitary-closed-git-gate-");
    const closedPipe = join(scratch, "pipe-closed");
    const fixture = join(scratch, "gate");
    // Hold the process alive after its real pipe closes so the writer sees the close first.
    writeFileSync(fixture, '#!/bin/sh\nexec 3<&-\n: > "$2"\nread -r ignored\n', { mode: 0o700 });
    const admitted = deferred<{ pid: number; permit: () => void }>();
    const run = runGitDirectly("git", [closedPipe], {
      ...limits(),
      launchGate: {
        file: fixture,
        register: (pid, _ownGroup, permit) => admitted.resolve({ pid, permit }),
      },
    });
    const failed = expect(run).rejects.toMatchObject({ signal: "SIGUSR1", killed: false });
    const { pid, permit } = await admitted.promise;
    const signalGate = () => {
      try {
        process.kill(pid, "SIGUSR1");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    try {
      await vi.waitFor(() => expect(existsSync(closedPipe)).toBe(true));
      permit();
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      signalGate();
    }
    await failed;
  });
});

describe("a git with no helper ready", () => {
  const spawners: [string, HostChildSpawner][] = [
    [
      "that has not said it is ready",
      {
        spawn: () => ({
          pid: undefined,
          postMessage: () => {
            throw new Error("a git was handed to a helper that is not ready");
          },
          onMessage: () => {},
          onExit: () => {},
          kill: () => {},
        }),
      },
    ],
    [
      "that cannot start",
      {
        spawn: () => {
          throw new Error("no process could start");
        },
      },
    ],
  ];

  it.each(spawners)("starts directly beside a helper %s", async (_, spawner) => {
    const release = adoptGitHelper(spawner);
    try {
      expect(await runGitProcess("git", ["--version"], limits())).toMatch(/^git version /);
    } finally {
      release();
    }
  });
});
