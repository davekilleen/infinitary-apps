import {
  type ChangeFileStat,
  type ChangeTestCounts,
  changeFileStatSchema,
} from "@shared/changeFileStat";
import { changeReadingBase } from "./changeReading";
import { isTestPath, testCounts } from "./changeTestCounts";
import { git } from "./git";

// Larger files are left uncounted rather than read whole into memory.
const MAX_TEST_FILE_BYTES = 2 * 1024 * 1024;
// A change touching more test files than this is counted for none: the
// merge question has a 20 s deadline (MERGE_DECISION_DEADLINE_MS) and
// each file takes up to four git reads.
const MAX_TEST_FILES = 100;
const READS_AT_ONCE = 8;

/**
 * Both reads name immutable commits. Never request a patch or interpret git's quoted path display.
 * Each changed test file also carries its test counts (`changeTestCounts.ts`): the host reads the file's
 * two versions itself and only the counts leave this function.
 */
export async function changeFileStats(
  repo: string,
  destination: string | undefined,
  head: string,
  batchBases?: readonly string[],
): Promise<ChangeFileStat[]> {
  // Only recorded batch boundaries may exclude unmerged work; an ordinary task parent may itself be part of what merges.
  const base = await changeReadingBase(repo, head, { defaultBranch: destination, batchBases });
  const args = [
    "-z",
    "--no-renames",
    "--ignore-submodules=none",
    "--no-ext-diff",
    "--no-textconv",
    base,
    head,
    "--",
  ];
  const [names, counts] = await Promise.all(
    ["--name-status", "--numstat"].map((flag) =>
      git(repo, ["diff", flag, ...args], { trim: false }),
    ),
  );
  const field = (value: string) => {
    if (!value) return [];
    if (!value.endsWith("\0")) throw new Error("Truncated changed-file reading");
    return value.slice(0, -1).split("\0");
  };
  const status = field(names ?? "");
  const rows = field(counts ?? "");
  if (status.length !== 2 * rows.length) throw new Error("Incomplete changed-file reading");
  const stats = rows.map((row, index) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    if (!match || match[3] !== status[2 * index + 1])
      throw new Error("Mismatched changed-file reading");
    return changeFileStatSchema.parse({
      path: match[3],
      status: status[2 * index],
      added: match[1] === "-" ? null : Number(match[1]),
      deleted: match[2] === "-" ? null : Number(match[2]),
    });
  });
  const tested = stats.filter((stat) => stat.added !== null && isTestPath(stat.path));
  if (!tested.length || tested.length > MAX_TEST_FILES) return stats;
  const found = new Map<string, ChangeTestCounts>();
  let next = 0;
  const reader = async () => {
    while (next < tested.length) {
      const stat = tested[next++] as ChangeFileStat;
      const [before, after] = await Promise.all([
        stat.status === "A" ? null : fileAt(repo, base, stat.path),
        stat.status === "D" ? null : fileAt(repo, head, stat.path),
      ]);
      // An unreadable or oversized version leaves the file uncounted, never counted as empty.
      if (before === undefined || after === undefined) continue;
      const tests = testCounts(stat.path, before, after);
      if (tests) found.set(stat.path, tests);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, tested.length) }, reader));
  return stats.map((stat) => {
    const tests = found.get(stat.path);
    return tests ? { ...stat, tests } : stat;
  });
}

/** One file's text at a commit, or undefined when it is missing, unreadable or too large to count. */
async function fileAt(repo: string, commit: string, path: string): Promise<string | undefined> {
  const object = `${commit}:${path}`;
  try {
    const size = Number(await git(repo, ["cat-file", "-s", object]));
    if (!Number.isFinite(size) || size > MAX_TEST_FILE_BYTES) return undefined;
    return await git(repo, ["cat-file", "blob", object], { trim: false });
  } catch {
    return undefined;
  }
}
