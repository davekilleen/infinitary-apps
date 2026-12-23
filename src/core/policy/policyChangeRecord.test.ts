import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TIMED_OUT } from "../../../tests/fixtures/policyProgramAnswers";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createManagedPolicy, keepsStableNow } from "./managedPolicy";
import { policyChangeRecordPath } from "./policyChangeRecord";
import { POLICY_REGISTRY_KEY, type PolicyIo, systemPolicyIo } from "./readPolicy";

// INF-15837's approved plan, part policy-read-reason (#2124): an unreadable
// source says why and since when, and the owner that keeps a data folder's
// files records each change of a source in logs/policy-changes.jsonl, with
// the programs the read started and no policy value; part policy-read-hold
// adds the held state.

const MACHINE = `HKEY_LOCAL_MACHINE\\${POLICY_REGISTRY_KEY}`;
const USER = `HKEY_CURRENT_USER\\${POLICY_REGISTRY_KEY}`;
const REG = "C:\\Windows\\System32\\reg.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/** `reg query` as Windows answers it on a PC whose machine key turns the browser off. */
const REG_ANSWERS: Record<string, { code: number; stdout: string }> = {
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies": {
    code: 0,
    stdout: ["", "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Infinitary", ""].join("\r\n"),
  },
  "HKEY_CURRENT_USER\\SOFTWARE\\Policies": { code: 0, stdout: "\r\n" },
  [MACHINE]: {
    code: 0,
    stdout: ["", MACHINE, "    disableBrowser    REG_DWORD    0x1", ""].join("\r\n"),
  },
};

/**
 * A stand-in reg and Windows PowerShell that answer in 40 ms or, while
 * `silent`, are stopped at their 10 s limit. Its clock moves to each
 * program's end, so programs the reader starts side by side overlap as real
 * ones do.
 */
function slowPc() {
  const clock = { now: Date.parse("2026-12-19T22:00:00.000Z") };
  const pc = {
    silent: false,
    clock,
    io: {
      ...systemPolicyIo(),
      readText: async () => null,
      list: async () => null,
      reg: REG,
      powershell: POWERSHELL,
      run: async (file: string, args: readonly string[]) => {
        const start = clock.now;
        await new Promise((resolve) => setImmediate(resolve));
        clock.now = Math.max(clock.now, start + (pc.silent ? 10_000 : 40));
        if (pc.silent) return TIMED_OUT;
        if (file === POWERSHELL) return { code: 1, stdout: "" };
        return REG_ANSWERS[args[1] ?? ""] ?? { code: 1, stdout: "" };
      },
    } satisfies PolicyIo,
  };
  return pc;
}

it("records each change of a Windows key with why, since when and each program's time, and no value", async () => {
  const data = scratchDir("policy-changes-");
  const record = policyChangeRecordPath(data);
  const pc = slowPc();
  pc.silent = true;
  const owner = await createManagedPolicy({
    platform: "win32",
    env: {},
    standIns: {},
    io: pc.io,
    changes: record,
    address: { userAgent: "Infinitary", folder: join(data, "policy"), now: () => pc.clock.now },
  });
  // Three reg runs: both hives' Policies listings side by side, then the
  // machine key, 40 ms each, so an answered read ends 80 ms after it starts;
  // a silent read is both listings side by side, then PowerShell, 10 s each.
  const answered = [
    { program: "reg", outcome: "answered", ms: 40 },
    { program: "reg", outcome: "answered", ms: 40 },
    { program: "reg", outcome: "answered", ms: 40 },
  ];
  const silent = [
    { program: "reg", outcome: "no-answer", ms: 10_000 },
    { program: "reg", outcome: "no-answer", ms: 10_000 },
    { program: "powershell", outcome: "no-answer", ms: 10_000 },
  ];
  const startAt = "2026-12-19T22:00:20.000Z";
  try {
    // The run's first read got no answer, so nothing is held.
    expect(owner.current().sources).toEqual([
      expect.objectContaining({
        location: MACHINE,
        state: "unreadable",
        problem: "no-answer",
        unreadableSince: startAt,
      }),
      expect.objectContaining({
        location: USER,
        state: "unreadable",
        problem: "no-answer",
        unreadableSince: startAt,
      }),
    ]);
    // A second silent read keeps the first one's since and writes no line.
    await owner.refresh();
    expect(owner.current().sources[0]?.unreadableSince).toBe(startAt);
    pc.silent = false;
    await owner.refresh();
    expect(owner.current().sources).toEqual([
      expect.not.objectContaining({ unreadableSince: expect.anything() }),
    ]);
    // INF-15837's plan, part policy-read-hold (#2124): a silent read after an
    // answered one holds that reading, and the record says held.
    pc.silent = true;
    await owner.refresh();
    expect(owner.current().sources).toEqual([
      expect.objectContaining({
        location: MACHINE,
        state: "read",
        notAnsweringSince: "2026-12-19T22:01:00.080Z",
        heldUntil: "2026-12-19T22:02:00.080Z",
      }),
    ]);
    pc.silent = false;
    await owner.refresh();
  } finally {
    owner.stop();
  }

  const text = readFileSync(record, "utf8");
  expect(text).not.toContain("disableBrowser");
  const machine = { location: MACHINE, kind: "windows-machine" };
  const user = { location: USER, kind: "windows-user" };
  const lines = (at: string, from: string, to: string, programs: unknown[], problem?: string) =>
    [machine, user].map((place, i) => ({
      at,
      ...place,
      from: from.split("/")[i],
      to: to.split("/")[i],
      ...(problem ? { problem } : {}),
      programs,
    }));
  expect(
    text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    ...lines(startAt, "start/start", "unreadable/unreadable", silent, "no-answer"),
    ...lines("2026-12-19T22:00:40.080Z", "unreadable/unreadable", "read/absent", answered),
    ...lines("2026-12-19T22:01:00.080Z", "read/absent", "held/held", silent, "no-answer"),
    ...lines("2026-12-19T22:01:00.160Z", "held/held", "read/absent", answered),
  ]);
});

it("writes no line from an owner that only loads the data folder's files", async () => {
  const data = scratchDir("policy-changes-load-");
  const record = policyChangeRecordPath(data);
  const pc = slowPc();
  pc.silent = true;
  await keepsStableNow({
    platform: "win32",
    env: {},
    standIns: {},
    io: pc.io,
    changes: record,
    userAgent: "Infinitary",
  });
  expect(existsSync(record)).toBe(false);
});
