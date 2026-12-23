import { isDeepStrictEqual } from "node:util";
import { type ManagedPolicy, type PolicySource, UNMANAGED } from "@shared/managedPolicy";
import { afterEach, expect, it, vi } from "vitest";
import { TIMED_OUT } from "../../../tests/fixtures/policyProgramAnswers";
import { ManagedPolicyOwner, POLICY_HOLD_MS } from "./managedPolicy";
import { POLICY_REGISTRY_KEY, type PolicyIo, type PolicyPlaces } from "./readPolicy";

// INF-15837's approved plan, part policy-read-hold (#2124): a source whose
// read gets no answer keeps the reading its last answered read gave, no
// source included, for 60 s from the end of the first read that got none,
// then is unreadable by a timer; any answer ends the hold, a refusal or a
// broken value being unreadable at once; nothing from before the start is
// held. Checked on the real owner and reader over every run of up to four
// reads, each an answer, no answer, a refusal or a broken value, with 5 s or
// 45 s between reads and 90 s with no read after the last.

const MACHINE = `HKEY_LOCAL_MACHINE\\${POLICY_REGISTRY_KEY}`;
const USER = `HKEY_CURRENT_USER\\${POLICY_REGISTRY_KEY}`;
const MACHINE_POLICIES = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies";
const USER_POLICIES = "HKEY_CURRENT_USER\\SOFTWARE\\Policies";
const REG = "C:\\Windows\\System32\\reg.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PLACES: PolicyPlaces = { registry: { key: POLICY_REGISTRY_KEY, hives: ["HKLM", "HKCU"] } };

type Outcome = "answer" | "no answer" | "refusal" | "broken value";
const OUTCOMES: Outcome[] = ["answer", "no answer", "refusal", "broken value"];
const GAPS = [5_000, 45_000];
const MAX_READS = 4;
const TAIL_MS = 90_000;
/** How long each stand-in program takes: a real reg answers in tens of milliseconds. */
const ANSWER_MS = 40;
/** `systemPolicyIo`'s limit on each program. */
const LIMIT_MS = 10_000;

/**
 * What an answered read at each position finds on the machine key: a
 * different reading each time, the second being no key at all, so the
 * reading that applies names the read that gave it. The account key is
 * never there.
 */
const READINGS: (Record<string, 1> | null)[] = [
  { disableBrowser: 1 },
  null,
  { disableRemoteAccess: 1 },
  { disableBrowser: 1, disableRemoteAccess: 1 },
];

const listing = (root: string, children: string[]) => ({
  code: 0,
  stdout: ["", ...children.map((child) => `${root}\\${child}`), ""].join("\r\n"),
});

/**
 * A stand-in reg and Windows PowerShell answering each read as the run says.
 * After a refusal the reader asks only PowerShell, so it answers the same
 * outcomes in its own JSON.
 */
function windowsPc() {
  const pc = { outcome: "answer" as Outcome, read: 0 };
  const after = <T>(ms: number, answer: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(answer), ms));
  const io: PolicyIo = {
    readText: async () => null,
    list: async () => null,
    plutil: "/usr/bin/plutil",
    reg: REG,
    powershell: POWERSHELL,
    run: async (file, args) => {
      const reading = READINGS[pc.read] ?? null;
      if (pc.outcome === "no answer") return after(LIMIT_MS, TIMED_OUT);
      if (file === POWERSHELL) {
        const machine =
          pc.outcome === "refusal"
            ? { state: "refused" }
            : pc.outcome === "broken value"
              ? { state: "read", values: { disableBrowser: { kind: "String", value: "1" } } }
              : reading
                ? {
                    state: "read",
                    values: Object.fromEntries(
                      Object.keys(reading).map((key) => [key, { kind: "DWord", value: "1" }]),
                    ),
                  }
                : { state: "absent" };
        const user = pc.outcome === "refusal" ? { state: "refused" } : { state: "absent" };
        return after(ANSWER_MS, {
          code: 0,
          stdout: `${JSON.stringify({ HKLM: machine, HKCU: user })}\r\n`,
        });
      }
      if (pc.outcome === "refusal") return after(ANSWER_MS, { code: 1, stdout: "" });
      const asked = args[1] ?? "";
      const keyThere = pc.outcome === "broken value" || reading !== null;
      if (asked === MACHINE_POLICIES)
        return after(
          ANSWER_MS,
          listing(MACHINE_POLICIES, keyThere ? ["Microsoft", "Infinitary"] : ["Microsoft"]),
        );
      if (asked === USER_POLICIES) return after(ANSWER_MS, listing(USER_POLICIES, ["Microsoft"]));
      const values =
        pc.outcome === "broken value"
          ? ["    disableBrowser    REG_SZ    1"]
          : Object.keys(reading ?? {}).map((key) => `    ${key}    REG_DWORD    0x1`);
      return after(ANSWER_MS, { code: 0, stdout: ["", MACHINE, ...values, ""].join("\r\n") });
    },
  };
  return { pc, io };
}

/** What one key should come to, with no stamp of when it turned unreadable. */
type Expected =
  | { kind: "none" }
  | { kind: "read"; read: number }
  | { kind: "held"; read: number; since: number }
  | { kind: "unreadable"; why: "no-answer" | "refused" | "not-policy" };

type Place = { hive: "machine" | "user"; kind: string; location: string };
const PLACES_READ: Place[] = [
  { hive: "machine", kind: "windows-machine", location: MACHINE },
  { hive: "user", kind: "windows-user", location: USER },
];

function expectedSource(place: Place, state: Expected): unknown[] {
  if (state.kind === "none") return [];
  if (state.kind === "unreadable")
    return [
      {
        kind: place.kind,
        location: place.location,
        state: "unreadable",
        values: {},
        unknownKeys: [],
        unknownValues: [],
        problem: state.why,
        ...(state.why === "not-policy" ? { problemKey: "disableBrowser" } : {}),
      },
    ];
  const reading = place.hive === "machine" ? READINGS[state.read] : null;
  if (!reading) return [];
  return [
    {
      kind: place.kind,
      location: place.location,
      state: "read",
      values: Object.fromEntries(Object.keys(reading).map((key) => [key, true])),
      unknownKeys: [],
      unknownValues: [],
      ...(state.kind === "held"
        ? {
            notAnsweringSince: new Date(state.since).toISOString(),
            heldUntil: new Date(state.since + POLICY_HOLD_MS).toISOString(),
          }
        : {}),
    },
  ];
}

/**
 * The rule for one key, worked out from the reads' outcomes and end times
 * alone: what applies at `at`. The account key is never there, so an answer
 * or a broken value finds no source at it. A deadline at the same moment as
 * a read's end comes first, as the owner's timer, set earlier, fires first.
 */
function ruleAt(place: Place, reads: { outcome: Outcome; end: number }[], at: number): Expected {
  let state: Expected = { kind: "none" };
  let answered: number | null = null;
  const expire = (until: number) => {
    if (state.kind === "held" && state.since + POLICY_HOLD_MS <= until) {
      state = { kind: "unreadable", why: "no-answer" };
      answered = null;
    }
  };
  for (const [index, { outcome, end }] of reads.entries()) {
    if (end > at) break;
    expire(end);
    if (outcome === "answer" || (outcome === "broken value" && place.hive === "user")) {
      state = { kind: "read", read: index };
      answered = index;
    } else if (outcome === "refusal" || outcome === "broken value") {
      state = { kind: "unreadable", why: outcome === "refusal" ? "refused" : "not-policy" };
      answered = null;
    } else if (state.kind !== "held") {
      state =
        answered === null
          ? { kind: "unreadable", why: "no-answer" }
          : { kind: "held", read: answered, since: end };
    }
  }
  expire(at);
  return state;
}

const expectedAt = (reads: { outcome: Outcome; end: number }[], at: number) =>
  PLACES_READ.flatMap((place) => expectedSource(place, ruleAt(place, reads, at)));

const without = (source: PolicySource) => {
  const { unreadableSince: _since, ...rest } = source;
  return rest;
};

type Run = { outcomes: Outcome[]; gaps: number[] };

function everyRun(): Run[] {
  const runs: Run[] = [];
  let partial: Run[] = OUTCOMES.map((outcome) => ({ outcomes: [outcome], gaps: [] }));
  for (let reads = 1; reads <= MAX_READS; reads++) {
    runs.push(...partial);
    partial = partial.flatMap((run) =>
      OUTCOMES.flatMap((outcome) =>
        GAPS.map((gap) => ({ outcomes: [...run.outcomes, outcome], gaps: [...run.gaps, gap] })),
      ),
    );
  }
  return runs;
}

async function drive(run: Run) {
  vi.useFakeTimers({ now: Date.parse("2026-12-19T22:00:00.000Z") });
  const { pc, io } = windowsPc();
  const owner = new ManagedPolicyOwner(PLACES, io, UNMANAGED);
  const published: { at: number; policy: ManagedPolicy }[] = [];
  owner.subscribe((policy) => published.push({ at: Date.now(), policy }));
  const reads: { outcome: Outcome; end: number }[] = [];
  try {
    for (const [index, outcome] of run.outcomes.entries()) {
      if (index > 0) await vi.advanceTimersByTimeAsync(run.gaps[index - 1] ?? 0);
      pc.outcome = outcome;
      pc.read = index;
      let done = false;
      void owner.refresh().then(() => {
        done = true;
      });
      while (!done) await vi.advanceTimersToNextTimerAsync();
      reads.push({ outcome, end: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(TAIL_MS);
    return { reads, published, end: Date.now() };
  } finally {
    owner.stop();
    vi.useRealTimers();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

it(`applies a silent source's last reading no more than ${POLICY_HOLD_MS / 1000} s, never one from before the start or after a refusal, in every run of up to ${MAX_READS} reads`, async () => {
  const runs = everyRun();
  // 4 + 4·4·2 + 4·(4·2)² + 4·(4·2)³ runs.
  expect(runs).toHaveLength(2340);
  const wrong: unknown[] = [];
  for (const run of runs) {
    const { reads, published, end } = await drive(run);
    // Every moment either side can change: each read's end, each deadline
    // and each publication; between two of them both stay as they are.
    const moments = new Set<number>([end]);
    for (const read of reads) {
      moments.add(read.end);
      moments.add(read.end + POLICY_HOLD_MS);
    }
    for (const { at } of published) moments.add(at);
    for (const at of [...moments].sort((a, b) => a - b)) {
      if (at < (reads[0]?.end ?? 0) || at > end) continue;
      const policy = published.filter((each) => each.at <= at).at(-1)?.policy ?? UNMANAGED;
      const expected = expectedAt(reads, at);
      const actual = policy.sources.map(without);
      if (!isDeepStrictEqual(actual, expected)) {
        wrong.push({ run, reads, at: new Date(at).toISOString(), expected, actual });
        break;
      }
    }
  }
  expect(wrong.slice(0, 3)).toEqual([]);
}, 600_000);
