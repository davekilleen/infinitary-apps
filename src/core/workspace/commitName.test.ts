import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { commitIdentityRevision, ForgeSignInStore } from "../forge/signIns";
import { hostEnv, withTaskShell } from "../hostEnv";
import {
  RESOLVE_TIMEOUT_MS,
  resolveCommitName,
  sessionCommitName,
  withCommitName,
} from "./commitName";
import * as gitProcess from "./gitProcess";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * INF-6779's approved plan, part 1: a crew commit carries the name the
 * computer's saved git settings give, and a command that passes a stand-in
 * name with `-c` cannot replace it. SCR-2867's approved plan, part
 * account-address, puts a connection's Commits as above those settings and
 * the account's private address below them, and Infinitary last.
 */
describe("a crewmate session's commit name", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = scratchDir("infinitary-commit-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const name of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv(`GIT_${name}_NAME`, undefined);
      vi.stubEnv(`GIT_${name}_EMAIL`, undefined);
    }
    repo = scratchDir("infinitary-commit-repo-");
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Commits in the session's shell with a stand-in name passed by `-c`, and reads the commit's author and committer. */
  async function commitWithStandIn(identity = resolveCommitName(repo)): Promise<string> {
    const shell = withCommitName(undefined, await identity);
    const env = withTaskShell(hostEnv(), shell);
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=Crewmate",
        "-c",
        "user.email=crew@infinitary.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "work",
      ],
      { env },
    );
    return execFileSync("git", ["-C", repo, "log", "-1", "--format=%an <%ae> | %cn <%ce>"], {
      encoding: "utf8",
    }).trim();
  }

  it("uses the task branch’s connection for both commit fields without substituting Git defaults for damaged settings", async () => {
    const store = new ForgeSignInStore(join(home, "forges"));
    const saved = () =>
      sessionCommitName(repo, { branch: "main" }, (host) => ({
        commitsAs: store.commitIdentity(host),
        account: store.accountAddress(host),
      }));
    const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    run("config", "user.name", "Repository Example");
    run("config", "user.email", "repo@example.invalid");
    const fallback =
      "Repository Example <repo@example.invalid> | Repository Example <repo@example.invalid>";
    expect(await commitWithStandIn(saved())).toBe(fallback);
    run("remote", "add", "origin", "https://github.com/example/project.git");
    expect(await commitWithStandIn(saved())).toBe(fallback);
    const record = { token: "fixture", scopes: [], createdAt: 1, login: null };
    for (const [host, label] of [
      ["github.com", "Hub"],
      ["gitlab.com", "Lab"],
    ] as const) {
      store.write(host, record);
      store.setCommitIdentity(
        host,
        {
          name: `${label} Example`,
          email: `${label.toLowerCase()}@example.invalid`,
        },
        commitIdentityRevision(record),
      );
    }
    expect(await commitWithStandIn(saved())).toBe(
      "Hub Example <hub@example.invalid> | Hub Example <hub@example.invalid>",
    );
    run("remote", "add", "task", "git@gitlab.com:example/project.git");
    run("config", "--global", "branch.main.remote", "origin");
    run("config", "branch.main.remote", "task");
    run("config", "--global", "remote.task.url", "https://github.com/example/old.git");
    run("config", "--unset-all", "remote.task.url");
    run("config", "--add", "remote.task.url", "");
    run("config", "--add", "remote.task.url", "git@gitlab.com:example/project.git");
    run("checkout", "--detach");
    expect(await commitWithStandIn(saved())).toBe(
      "Lab Example <lab@example.invalid> | Lab Example <lab@example.invalid>",
    );
    writeFileSync(join(store.dirFor("gitlab.com"), "commit-identity.json"), "{}");
    await expect(commitWithStandIn(saved())).rejects.toThrow("Cannot read the commit identity");
    store.setCommitIdentity("gitlab.com", null, commitIdentityRevision(record));
    expect(await commitWithStandIn(saved())).toBe(fallback);
  });

  // SCR-2867's approved plan, part account-address: a crew commit on a
  // task whose project lives on GitHub carries, highest first, the
  // connection's Commits as, Git's settings, the signed-in account's private
  // address, then Infinitary. Bounded check: every one of the 2^3
  // combinations of the three optional sources, each committed through real
  // git in the session's shell.
  it("commits under the first name present, in order, for every combination of sources", async () => {
    const store = new ForgeSignInStore(join(home, "forges"));
    const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    run("remote", "add", "origin", "https://github.com/example/project.git");
    const commitsAs = "Commits As <commits-as@example.invalid>";
    const gitSettings = "Git Settings <git@example.invalid>";
    const account = "The Octocat <583231+octocat@users.noreply.github.com>";
    const infinitary = "Infinitary <infinitary@localhost>";
    for (let combination = 0; combination < 8; combination += 1) {
      const has = {
        commitsAs: (combination & 1) !== 0,
        git: (combination & 2) !== 0,
        account: (combination & 4) !== 0,
      };
      store.remove("github.com");
      const record = {
        token: "fixture",
        scopes: [],
        createdAt: 1,
        login: "octocat",
        user: "583231",
        ...(has.account
          ? {
              address: {
                name: "The Octocat",
                email: "583231+octocat@users.noreply.github.com",
              },
            }
          : {}),
      };
      store.write("github.com", record);
      if (has.commitsAs)
        store.setCommitIdentity(
          "github.com",
          { name: "Commits As", email: "commits-as@example.invalid" },
          commitIdentityRevision(record),
        );
      if (has.git) {
        run("config", "user.name", "Git Settings");
        run("config", "user.email", "git@example.invalid");
      } else {
        // Git refuses to remove a section that is already gone; either way none is saved.
        spawnSync("git", ["-C", repo, "config", "--remove-section", "user"]);
      }
      const expected = has.commitsAs
        ? commitsAs
        : has.git
          ? gitSettings
          : has.account
            ? account
            : infinitary;
      const name = sessionCommitName(repo, { branch: "main" }, (host) => ({
        commitsAs: store.commitIdentity(host),
        account: store.accountAddress(host),
      }));
      expect({ has, commit: await commitWithStandIn(name) }).toEqual({
        has,
        commit: `${expected} | ${expected}`,
      });
    }
  });

  it("commits under the person's saved name whatever name the command passes", async () => {
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n",
    );

    expect(await commitWithStandIn()).toBe(
      "Ada Lovelace <ada@example.com> | Ada Lovelace <ada@example.com>",
    );
  });

  // An app started from a crewmate's shell inherits that shell's pair; the
  // plan reads the name from saved settings alone.
  it("resolves the saved name, not one the app inherited", async () => {
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n",
    );
    vi.stubEnv("GIT_AUTHOR_NAME", "Crewmate");
    vi.stubEnv("GIT_AUTHOR_EMAIL", "crew@infinitary.invalid");

    expect(await resolveCommitName(repo)).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.com",
    });
  });

  it("commits as Infinitary on a computer with no saved name", async () => {
    expect(await commitWithStandIn()).toBe(
      "Infinitary <infinitary@localhost> | Infinitary <infinitary@localhost>",
    );
  });

  /**
   * The ask this serves: when many tasks reopen their conversations at once,
   * as when a Claude account runs out, each reopen succeeds or is tried
   * again, instead of failing when its git reads pass one shared limit. Git
   * and its settings are real; the limit's clock is the test's.
   */
  describe("on a busy computer", () => {
    let store: ForgeSignInStore;

    beforeEach(() => {
      const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
      run("config", "user.name", "Repository Example");
      run("config", "user.email", "repo@example.invalid");
      // The task's branch pushes to another host than origin, so a read taken
      // as saying nothing would name origin's connection or the repository.
      run("remote", "add", "origin", "https://github.com/example/project.git");
      run("remote", "add", "task", "git@gitlab.com:example/project.git");
      run("config", "branch.main.remote", "task");
      store = new ForgeSignInStore(join(home, "forges"));
      const record = { token: "fixture", scopes: [], createdAt: 1, login: null };
      for (const [host, label] of [
        ["github.com", "Hub"],
        ["gitlab.com", "Lab"],
      ] as const) {
        store.write(host, record);
        store.setCommitIdentity(
          host,
          { name: `${label} Example`, email: `${label.toLowerCase()}@example.invalid` },
          commitIdentityRevision(record),
        );
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // 53 is how many conversations reopened in the same minute when the ask
    // was filed, and every one failed.
    it("names every one of 53 conversations opening at once, though the limit's time passes before most of their reads start", async () => {
      const opens = Array.from({ length: 53 }, () =>
        sessionCommitName(repo, { branch: "main" }, (host) => ({
          commitsAs: store.commitIdentity(host),
          account: store.accountAddress(host),
        })),
      );
      vi.advanceTimersByTime(RESOLVE_TIMEOUT_MS);

      // Every open is waited for, so a failing one leaves no read running into the next test.
      expect(await Promise.allSettled(opens)).toEqual(
        Array.from({ length: 53 }, () => ({
          status: "fulfilled",
          value: { name: "Lab Example", email: "lab@example.invalid" },
        })),
      );
    });

    // The per-read budget in docs/forge.md applies even inside branch lookup.
    it("retries heads and task marks independently without rereading successful heads", async () => {
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Start the work",
      ]);
      execFileSync("git", ["-C", repo, "config", "branch.main.infinitaryTask", "garden-planner"]);
      const run = gitProcess.runGitProcess;
      const attempts = { heads: 0, marks: 0 };
      const stopped = vi.spyOn(gitProcess, "runGitProcess").mockImplementation(async (...args) => {
        const [, command] = args;
        const read = command.includes("for-each-ref")
          ? "heads"
          : command.includes("--get-regexp")
            ? "marks"
            : null;
        if (read && ++attempts[read] <= 2) {
          throw Object.assign(new Error("Git did not finish"), {
            killed: true,
            code: read === "marks" ? 1 : null,
          });
        }
        return run(...args);
      });
      try {
        await expect(
          sessionCommitName(repo, { taskId: "garden-planner" }, (host) => ({
            commitsAs: store.commitIdentity(host),
            account: store.accountAddress(host),
          })),
        ).resolves.toEqual({ name: "Lab Example", email: "lab@example.invalid" });
        expect(attempts).toEqual({ heads: 3, marks: 3 });
      } finally {
        stopped.mockRestore();
      }
    });

    // The per-read budget in docs/forge.md applies even if a stopped config read exits with 1.
    it.each(["branch.main.remote", "remote.task.url"])(
      "retries %s when the timeout coincides with exit code 1",
      async (key) => {
        const run = gitProcess.runGitProcess;
        let attempts = 0;
        const stopped = vi
          .spyOn(gitProcess, "runGitProcess")
          .mockImplementation(async (...args) => {
            if (args[1].at(-1) === key && ++attempts === 1) {
              throw Object.assign(new Error("Git did not finish"), { killed: true, code: 1 });
            }
            return run(...args);
          });
        try {
          await expect(
            sessionCommitName(repo, { branch: "main" }, (host) => ({
              commitsAs: store.commitIdentity(host),
              account: store.accountAddress(host),
            })),
          ).resolves.toEqual({ name: "Lab Example", email: "lab@example.invalid" });
          expect(attempts).toBe(2);
        } finally {
          stopped.mockRestore();
        }
      },
    );

    // The timeout fix must preserve origin as the fallback for genuinely missing settings.
    it("uses origin when the task has no branch mark or saved remote", async () => {
      await expect(
        sessionCommitName(repo, { taskId: "legacy-garden-planner" }, (host) => ({
          commitsAs: store.commitIdentity(host),
          account: store.accountAddress(host),
        })),
      ).resolves.toEqual({ name: "Hub Example", email: "hub@example.invalid" });
    });

    // docs/forge.md gives each git behind the name its own limit, and on the search path's git 2.54
    // that includes the two that say which hooks to turn off.
    it.each([
      { read: "git's version", asked: '"$1" = --version', starts: 2 },
      { read: "the list of configured hooks", asked: '"$7" = "^hook\\..*\\.event$"', starts: 3 },
    ])("opens though $read hangs the first time", async ({ asked, starts }) => {
      const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const bin = scratchDir("infinitary-hanging-git-");
      const [log, hanging] = [join(bin, "starts"), join(bin, "hanging")];
      // It ends 1 when stopped, which from a list of settings otherwise means none.
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
if [ ${asked} ]; then
  echo start >> '${log}'
  if [ ! -e '${hanging}' ]; then
    trap 'exit 1' TERM
    sleep 30 &
    : > '${hanging}'
    wait
  fi
fi
[ "$1" = --version ] && { echo "git version 2.54.0"; exit; }
exec '${real}' "$@"
`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));
      const open = sessionCommitName(repo, { branch: "main" }, (host) => ({
        commitsAs: store.commitIdentity(host),
        account: store.accountAddress(host),
      }));
      while (!existsSync(hanging)) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(RESOLVE_TIMEOUT_MS);

      await expect(open).resolves.toEqual({ name: "Lab Example", email: "lab@example.invalid" });
      // Two settings are read behind this name. A version that never came is asked for again by the
      // second; a list that never came is asked for again by the first, then once by the second.
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(starts);
    });

    it("tries a git that never answers three times, then fails the open under no other name", async () => {
      const pipe = join(home, "never-written");
      execFileSync("mkfifo", [pipe]);
      let hangs = false;
      let ended = false;
      // Counted by their starts: other clocks can be pending beside a read's limit.
      let started = 0;
      const run = gitProcess.runGitProcess;
      const reads = vi.spyOn(gitProcess, "runGitProcess").mockImplementation((...args) => {
        const reading = run(...args);
        if (hangs && args[2].timeoutMs === RESOLVE_TIMEOUT_MS) started++;
        return reading;
      });
      const open = sessionCommitName(repo, { branch: "main" }, () => {
        // From here git reads this repository's settings through a named pipe
        // nothing writes to, so the read of Git's saved name, the one read
        // left, waits until its limit stops it.
        appendFileSync(join(repo, ".git", "config"), `[include]\n\tpath = ${pipe}\n`);
        hangs = true;
        // The name that would stand in if a stopped read were taken as "none saved".
        return {
          commitsAs: null,
          account: { name: "The Octocat", email: "octocat@users.noreply.example.invalid" },
        };
      }).finally(() => {
        ended = true;
      });
      open.catch(() => {});
      let stopped = 0;
      try {
        for (;;) {
          while (!ended && started === stopped)
            await new Promise((resolve) => setImmediate(resolve));
          // Ten is past any number of tries, so a read that never gives up ends here.
          if (ended || stopped === 10) break;
          stopped++;
          vi.advanceTimersByTime(RESOLVE_TIMEOUT_MS);
        }
      } finally {
        // A writer lets go any git a failure here left waiting on the pipe.
        closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
        reads.mockRestore();
      }

      expect(stopped).toBe(3);
      await expect(open).rejects.toThrow(
        "Git did not answer in time while reading this task's commit name.",
      );
    });
  });
});
