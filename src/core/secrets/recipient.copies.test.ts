import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { canonical, sha256 } from "./custody";
import { copiedSlots, operationKeys, prepareRecipient, recipientBase } from "./recipient";

/**
 * Intent: part 1 of INF-7917's approved plan (protected-run-check), with the
 * captain's choice "Allow for this task in place, and native programs where
 * they are": a protected run never names one of Infinitary's own task
 * commands; the app's git keeps working inside it; the check names which
 * parts start from a private copy; a native program runs where it is and is
 * hashed again right before it starts; and a decision saved when such a
 * program ran from a copy keeps meeting the same run. Every program is a real
 * one this computer runs; the app's command folder is a scratch stand-in.
 */

const SEARCH = "/usr/bin:/bin";
const POSIX = process.platform !== "win32";

/** A scratch app with its own task commands folder and the load wrapper inside it. */
function app() {
  const root = realpathSync(scratchDir("secrets-app-commands-"));
  const axiBin = join(root, "Resources", "axi-bin");
  mkdirSync(axiBin, { recursive: true });
  const wrapper = join(axiBin, "infinitary-load-axi");
  writeFileSync(wrapper, '#!/bin/sh\nexec "$@"\n');
  chmodSync(wrapper, 0o755);
  const cwd = join(root, "work");
  mkdirSync(cwd);
  return { root, axiBin, wrapper, cwd };
}

describe.runIf(POSIX)("a protected run and Infinitary's own task commands", () => {
  it("is refused when the program, a file argument or a script's #! interpreter is one", async () => {
    const a = app();
    writeFileSync(join(a.cwd, "heavy.sh"), `#!${a.wrapper}\necho hi\n`);
    chmodSync(join(a.cwd, "heavy.sh"), 0o755);
    // A link elsewhere still names the wrapper by its real path.
    symlinkSync(a.wrapper, join(a.cwd, "load"));
    const bind = (argv: string[], n: string) =>
      prepareRecipient(
        { argv, cwd: a.cwd, env: { KEY: "release-key" }, commands: [a.axiBin] },
        join(a.root, `run-${n}`),
        SEARCH,
      );
    expect(await bind([a.wrapper, "run", "--", "/bin/echo"], "program")).toEqual({
      refused: "task-command",
    });
    expect(await bind(["/usr/bin/env", a.wrapper, "/bin/echo"], "env")).toEqual({
      refused: "task-command",
    });
    expect(await bind(["./heavy.sh"], "shebang")).toEqual({ refused: "task-command" });
    expect(await bind(["./load"], "link")).toEqual({ refused: "task-command" });
  });

  it("is not refused for a program only named like the wrapper outside the app's folders", async () => {
    const a = app();
    const look = join(a.cwd, "infinitary-load-axi");
    writeFileSync(look, "#!/bin/sh\necho hi\n");
    chmodSync(look, 0o755);
    const recipient = await prepareRecipient(
      { argv: [look], cwd: a.cwd, env: { KEY: "release-key" }, commands: [a.axiBin] },
      join(a.root, "run"),
      SEARCH,
    );
    expect("refused" in recipient).toBe(false);
    if (!("refused" in recipient)) await recipient.dispose();
  });
});

describe("what reaches a protected run from the app's environment", () => {
  it("keeps the app's git folder, which its git launcher needs, and drops the task channel", () => {
    const env = recipientBase(
      {
        PATH: "/Applications/Infinitary.app/Contents/Resources/git-bin:/usr/bin:/bin",
        INFINITARY_GIT_DIR: "/Applications/Infinitary.app/Contents/Resources/git",
        INFINITARY_AXI_CHANNEL:
          "/Users/captain/Library/Application Support/infinitary/axi/task.key",
      },
      "darwin",
      undefined,
    );
    expect(env.INFINITARY_GIT_DIR).toBe("/Applications/Infinitary.app/Contents/Resources/git");
    expect(env.INFINITARY_AXI_CHANNEL).toBeUndefined();
  });
});

describe.runIf(POSIX)("which parts of a protected run start from a private copy", () => {
  it("names a script the account can change and each file argument, and nothing for a system program alone", async () => {
    const root = realpathSync(scratchDir("secrets-copies-"));
    writeFileSync(join(root, "deploy.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(root, "deploy.sh"), 0o755);
    writeFileSync(join(root, "notes.txt"), "release notes");
    const bind = async (argv: string[], n: string) => {
      const recipient = await prepareRecipient(
        { argv, cwd: root, env: { KEY: "release-key" } },
        join(root, `run-${n}`),
        SEARCH,
      );
      if ("refused" in recipient) throw new Error(`Refused: ${recipient.refused}`);
      await recipient.dispose();
      return copiedSlots(recipient.facts);
    };
    expect(await bind(["./deploy.sh"], "script")).toEqual(["script"]);
    expect(await bind(["/bin/cat", "notes.txt"], "files")).toEqual(["files"]);
    expect(await bind(["/bin/echo", "release"], "system")).toEqual([]);
  });
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "a native program the account can change",
  () => {
    /** The system's own `true`, copied to a folder this account writes, as a Homebrew program is. */
    function tools() {
      const root = realpathSync(scratchDir("secrets-native-"));
      const program = join(root, "bin", "true");
      mkdirSync(join(root, "bin"));
      copyFileSync(realpathSync("/usr/bin/true"), program);
      chmodSync(program, 0o755);
      return { root, program };
    }

    it("runs where it is and is hashed again right before it starts", async () => {
      const t = tools();
      const recipient = await prepareRecipient(
        { argv: [t.program], cwd: t.root, env: { KEY: "release-key" } },
        join(t.root, "run"),
        SEARCH,
      );
      if ("refused" in recipient) throw new Error(`Refused: ${recipient.refused}`);
      expect(recipient.facts.executable).toMatchObject({ path: t.program, copied: false });
      expect(recipient.checkedAgain).toEqual([t.program]);
      expect(copiedSlots(recipient.facts)).toEqual([]);
      expect(
        await recipient.launch({ KEY: Buffer.from("invented") }, { PATH: SEARCH }, () => true),
      ).toEqual({ exitCode: 0 });
      // Swapped after its card: it never starts.
      writeFileSync(t.program, "#!/bin/sh\nexit 0\n");
      expect(await recipient.check()).toBe(false);
      expect(
        await recipient.launch({ KEY: Buffer.from("invented") }, { PATH: SEARCH }, () => true),
      ).toBe("changed");
      await recipient.dispose();
    });

    it("keeps meeting a decision saved when the same run started from a copy", async () => {
      const t = tools();
      const recipient = await prepareRecipient(
        { argv: [t.program, "--release"], cwd: t.root, env: { KEY: "release-key" } },
        join(t.root, "run"),
        SEARCH,
      );
      if ("refused" in recipient) throw new Error(`Refused: ${recipient.refused}`);
      await recipient.dispose();
      // The key the earlier version gave this run: the same facts, the program read as copied.
      const earlier = sha256(
        canonical({
          ...recipient.facts,
          executable: { ...recipient.facts.executable, copied: true },
        }),
      );
      expect(recipient.operations).toEqual([recipient.operation, earlier]);
      // Its earlier key names no project.
      expect(recipient.follows).toBeUndefined();
      expect(recipient.checkedAgain).toEqual([recipient.facts.executable.path]);
      expect(
        operationKeys(recipient.facts, undefined, undefined, recipient.checkedAgain).operations,
      ).toContain(earlier);
    });
  },
);
