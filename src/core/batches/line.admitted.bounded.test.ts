import type { BatchChange, BatchRecord } from "@shared/batches";
import { describe, expect, it } from "vitest";
import { enqueue, withdraw } from "./line";

// Intent: INF-16077's fix for INF-16005, whose version repaired under its kept approval joined
// the line hours after that approval, after a batch had formed, and was read as passed over by
// it. The rule: a version in line keeps when it last joined the line. Putting the same version in
// line again keeps that time, or keeps it unknown for an entry saved before join times were
// kept; a new version, or one coming back after it left the line, joins at the new time. The
// line's order stays the approvals' own whatever the join times.

const HOUR = 60 * 60_000;
const APPROVED = Date.UTC(2026, 11, 20, 5, 33, 11);
/** INF-16005's version before and after it was rebased onto main. */
const STACKED = "a42b067e32".padEnd(40, "0");
const REBASED = "728196a49e".padEnd(40, "0");
/** The version a held batch carried before the two above. */
const HELD = "3c9d1f0b27".padEnd(40, "0");
const MINE: BatchChange = {
  taskId: "inf-16005",
  branch: "inf/reopened-check-line-bba7",
  head: STACKED,
  title: "fix(settings): keep the live voice check line after Settings opens again",
  body: "Settings opened again still names the model a failed live voice test call tried.",
  at: APPROVED,
};
/** Approved a minute after INF-16005, and in line hours before its version joined. */
const OTHER: BatchChange = {
  taskId: "inf-15971",
  branch: "inf/inf-15971",
  head: "708b175ed4".padEnd(40, "0"),
  title: "fix(batches): another approved change",
  body: "Another approved change.",
  at: APPROVED + 60_000,
  admitted: APPROVED + 2 * 60_000,
};
const EMPTY: BatchRecord = { line: [OTHER], receipts: [], leftOut: [] };

type Joined = { head: string; admitted: number | undefined } | undefined;

/** Where each run starts: INF-16005's place, and what the rule says of its join time. */
const STARTS: { name: string; record: BatchRecord; mine: Joined }[] = [
  { name: "out of the line", record: EMPTY, mine: undefined },
  {
    name: "in line from before join times were kept",
    record: { ...EMPTY, line: [MINE, OTHER] },
    mine: { head: STACKED, admitted: undefined },
  },
  {
    // A held member re-approved at a new version waits in line while it stays in the held batch.
    name: "a member of the held batch",
    record: {
      ...EMPTY,
      formed: APPROVED + 2 * HOUR,
      open: {
        branch: "infinitary-batch/c711455c",
        head: "e1792f0241".padEnd(40, "0"),
        base: "8fdc641c39".padEnd(40, "0"),
        number: 2212,
        members: [{ ...MINE, head: HELD, admitted: APPROVED, commit: "6".repeat(40) }],
        since: APPROVED + 2 * HOUR,
        hold: {
          at: APPROVED + 3 * HOUR,
          head: "b536d50080".padEnd(40, "0"),
          reason: "checks",
          checks: ["unit"],
        },
      },
    },
    mine: undefined,
  },
  // Told to rebuild on a batch that merged while it waited: in line, read as left out.
  ...[APPROVED + HOUR, undefined].map((admitted) => ({
    name: `in line ${admitted === undefined ? "from before join times were kept" : "since an hour after approval"}, with a rebuild that stands`,
    record: {
      ...EMPTY,
      line: [{ ...MINE, ...(admitted !== undefined ? { admitted } : {}) }, OTHER],
      rebuilds: [
        {
          taskId: MINE.taskId,
          head: STACKED,
          on: "c0d23e8e99".padEnd(40, "0"),
          branch: "infinitary-batch/b0a1c2d3",
          members: [{ taskId: OTHER.taskId, head: OTHER.head }],
          at: APPROVED + 2 * HOUR,
          merged: true as const,
        },
      ],
    },
    mine: { head: STACKED, admitted },
  })),
];

type Step = { kind: "enqueue"; head: string } | { kind: "withdraw" };
const STEPS: Step[] = [
  { kind: "enqueue", head: STACKED },
  { kind: "enqueue", head: REBASED },
  { kind: "withdraw" },
];

/** Every run of one to `bound` steps. */
function runs(bound: number): Step[][] {
  const all: Step[][] = [];
  const grow = (run: Step[]) => {
    if (run.length > 0) all.push(run);
    if (run.length < bound) for (const step of STEPS) grow([...run, step]);
  };
  grow([]);
  return all;
}

describe("when a version joined the line (INF-16005)", () => {
  it("bounded check: every run of up to 3 puts and withdrawals keeps the join time of a version that never left, and times a new or returning one by its put", () => {
    let cases = 0;
    for (const start of STARTS)
      for (const run of runs(3)) {
        let record = start.record;
        let expected = start.mine;
        run.forEach((step, index) => {
          const now = APPROVED + 3 * HOUR + index * 60_000;
          if (step.kind === "withdraw") {
            record = withdraw(record, MINE.taskId);
            expected = undefined;
            return;
          }
          // The writer times each put; a kept approval puts each version at its approval's time.
          record = enqueue(record, { ...MINE, head: step.head, admitted: now });
          if (expected?.head !== step.head) expected = { head: step.head, admitted: now };
        });
        const label = `${start.name}: ${run.map((step) => (step.kind === "withdraw" ? "withdraw" : step.head.slice(0, 10))).join(", ")}`;
        const mine = record.line.find((entry) => entry.taskId === MINE.taskId);
        expect(mine && { head: mine.head, admitted: mine.admitted }, label).toEqual(expected);
        if (mine)
          expect(
            record.line.map((entry) => entry.taskId),
            label,
          ).toEqual([MINE.taskId, OTHER.taskId]);
        cases += 1;
      }
    // 5 starts x (3 + 9 + 27) runs.
    expect(cases).toBe(195);
  });
});
