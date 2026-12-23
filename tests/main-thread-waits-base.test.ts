import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { baseReferences, fileProblems, scan } from "../scripts/main-thread-waits";
import { scratchDir } from "./helpers/scratchDirs";

// INF-16581: a held batch's version lists counts its combined code does not
// hold, so its fix's list update must not read as a rise.
it("reads the base's references from its code, with uncommitted, new and deleted files", () => {
  const root = scratchDir("infinitary-main-thread-files-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const copies = "src/core/placed/copies.ts";
  const moves = "src/core/placed/moves.ts";
  const writes = "src/core/placed/writes.ts";
  const ledger = "scripts/main-thread-files.json";
  const now = (...files: string[]) =>
    files.flatMap((file) => scan(file, readFileSync(join(root, file), "utf8")).files);
  git("init", "-q", "-b", "main");
  write(
    copies,
    'import { mkdirSync, statSync } from "node:fs";\nmkdirSync(pack);\nexport const size = statSync(file).size;\n',
  );
  write(writes, 'import { rmSync } from "node:fs";\nrmSync(old);\n');
  write(ledger, JSON.stringify({ [copies]: 1, [writes]: 1 }));
  git("add", "--all");
  git("commit", "-q", "-m", "a held batch: copies.ts holds 2, listed at 1");
  const held = git("rev-parse", "HEAD");
  write(ledger, JSON.stringify({ [copies]: 2, [writes]: 1 }));
  git("commit", "-q", "-am", "its fix lists the 2 references the code already held");
  const fixed = now(copies, writes);
  const base = baseReferences(root, held, fixed);
  expect(base.map(({ path, line, call }) => `${path}:${line}:${call}`).sort()).toEqual([
    `${copies}:2:mkdirSync`,
    `${copies}:3:statSync`,
    `${writes}:2:rmSync`,
  ]);
  expect(fileProblems(fixed, { [copies]: 2, [writes]: 1 }, base)).toEqual([]);

  // Uncommitted: the split moves statSync into a new file git does not track
  // yet, and folds writes.ts into it, deleting the file.
  write(copies, 'import { mkdirSync } from "node:fs";\nmkdirSync(pack);\n');
  write(
    moves,
    'import { rmSync, statSync } from "node:fs";\nrmSync(old);\nexport const size = statSync(file).size;\n',
  );
  rmSync(join(root, writes));
  const split = now(copies, moves);
  const splitBase = baseReferences(root, held, split);
  expect(splitBase.map(({ path, call }) => `${path}:${call}`).sort()).toEqual([
    `${copies}:mkdirSync`,
    `${copies}:statSync`,
    `${writes}:rmSync`,
  ]);
  expect(fileProblems(split, { [copies]: 1, [moves]: 2 }, splitBase)).toEqual([]);

  write(moves, `${readFileSync(join(root, moves), "utf8")}export const again = statSync(file);\n`);
  const added = now(copies, moves);
  expect(
    fileProblems(added, { [copies]: 1, [moves]: 3 }, baseReferences(root, held, added)),
  ).toEqual([
    `the change adds synchronous file references, 3 at its base and 4 now; moving references between files, as a split does, adds none, so use asynchronous I/O or a worker for the new ones. Check ${moves} from 0 to 3 (2:rmSync, 3:statSync, 4:statSync)`,
  ]);
});
