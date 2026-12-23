import { describe, expect, it } from "vitest";
import { AFFECTED_REQUEST_TITLE } from "../scripts/phone-last-pass";
import {
  type Check,
  type RequestRun,
  type RunJob,
  refusalLines,
  repeatRefusal,
} from "../scripts/phone-repeat-request";
import { jobStarts, loadYamlFile, workflowValue } from "./helpers/releaseWorkflows";

// Fix 4 of the Dec 22 daily velocity review, the captain's pick "Repo rule: phone requests refuse a repeat whole
// request after a failure": a tmp/ branch's phone or Android request of no named parts is refused while the branch's
// newest such request failed in a check job (docs/testing.md, "A retry after a failed phone request").

type Step = { id?: string; if?: string; env?: Record<string, string>; run?: string };
type Workflow = {
  "run-name": string;
  jobs: Record<string, { steps: Step[]; permissions?: Record<string, string> }>;
};
const workflows = {
  phone: loadYamlFile(".github/workflows/phone.yml") as Workflow,
  android: loadYamlFile(".github/workflows/android.yml") as Workflow,
};
const requestJob = (check: Check) => workflows[check].jobs.request!;
const PHONE_WHOLE = "phone · whole request";
const ANDROID_AFFECTED = "android · affected request";
const ANDROID_WHOLE = "android · whole request";

// A run as GitHub's run list gives it, its title what the workflow's run-name made of the request's inputs.
const run = (
  id: number,
  sha: string,
  display_title: string,
  conclusion: string | null,
): RequestRun => ({
  id,
  head_sha: sha,
  display_title,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
});
const jobsOf = (table: Record<number, RunJob[]>) => async (id: number) => table[id] ?? [];
const job = (name: string, conclusion: string): RunJob => ({ name, conclusion });

describe("a tmp/ branch's repeat whole phone request", () => {
  // tmp/check-phone-full-screen-cards's phone runs on Dec 22: run 1668 (51000583458) failed in one iPhone job, and the
  // affected requests 1670, 1671, 1673, 1676 and 1678 each repeated the whole selection at a repaired version and
  // failed; 1679 (51034670458) named parts.
  const runs = [
    run(51034670458, "05471b2524eac6b9811176b3eafa367dff690a25", "phone", "failure"),
    run(51031183460, "e47aa177c67cf3effff03f42f32a0dd654f0630d", AFFECTED_REQUEST_TITLE, "failure"),
    run(51027751439, "9606d3acbc74e497398b81db540fe8f9d23d51ed", AFFECTED_REQUEST_TITLE, "failure"),
    run(51011716519, "2fc85704af4c634e228d1499b9b149351c65f59d", AFFECTED_REQUEST_TITLE, "failure"),
    run(51008003324, "f0b04e23c46699d18a6c4fba43a766b08f583225", AFFECTED_REQUEST_TITLE, "failure"),
    run(51005194953, "aa81405f505e3e9001abd2cd8d3b62157e3da3cb", AFFECTED_REQUEST_TITLE, null),
    run(51000583458, "8a0b831252784ac5dc69a716976b952cded16444", AFFECTED_REQUEST_TITLE, "failure"),
  ];
  // Run 1668's jobs that did not end cancelled or skipped.
  const jobs1668 = [
    job("Manual request · Replace an older request of the same phone check", "success"),
    job("Manual request · Check phone check request", "success"),
    job("Manual request · Phone checks (job 10 of 12: iPhone)", "failure"),
  ];

  it("refuses run 1670, the first repeat, naming run 1668's failed job", async () => {
    const refusal = await repeatRefusal(
      "phone",
      runs,
      51005194953,
      jobsOf({ 51000583458: jobs1668 }),
    );
    expect(refusal?.run.id).toBe(51000583458);
    expect(refusal?.failed.map((one) => one.name)).toEqual([
      "Manual request · Phone checks (job 10 of 12: iPhone)",
    ]);
    const lines = refusalLines("phone", refusal!, "infinitary-labs/infinitary-apps").join(" ");
    expect(lines).toContain("run 51000583458 at 8a0b831252");
    expect(lines).toContain('{"parts":"<the failed part>","device":"<the device it failed on>"}');
    expect(lines).toContain(
      "POST /repos/infinitary-labs/infinitary-apps/actions/runs/51000583458/rerun-failed-jobs",
    );
  });

  it("reads a named-part run after the failure as no pass, so a later whole request is still refused", async () => {
    const later = run(
      51040000000,
      "05471b2524eac6b9811176b3eafa367dff690a25",
      AFFECTED_REQUEST_TITLE,
      null,
    );
    const refusal = await repeatRefusal(
      "phone",
      [later, ...runs],
      later.id,
      jobsOf({
        51031183460: [job("Manual request · Phone checks (job 3 of 14: iPad)", "failure")],
      }),
    );
    expect(refusal?.run.id).toBe(51031183460);
  });

  it("passes over a run refused in its request job, so the failure before it stays in force", async () => {
    const refused = run(
      51040000000,
      "05471b2524eac6b9811176b3eafa367dff690a25",
      PHONE_WHOLE,
      "failure",
    );
    const next = run(51040000001, "05471b2524eac6b9811176b3eafa367dff690a25", PHONE_WHOLE, null);
    const refusal = await repeatRefusal(
      "phone",
      [next, refused, ...runs],
      next.id,
      jobsOf({
        [refused.id]: [job("Manual request · Check phone check request", "failure")],
        51031183460: [job("Manual request · Phone checks (job 3 of 14: iPad)", "failure")],
      }),
    );
    expect(refusal?.run.id).toBe(51031183460);
  });

  it("lets a request through once the branch's newest whole request passed", async () => {
    // tmp/check-phone-draw-d608: 1665 (50971144134) failed, 1672 (51008148303) passed, and 1747 is the next request.
    const draw = [
      run(51155849842, "67986e109935f0fe2c8327b1cb3378135a977966", AFFECTED_REQUEST_TITLE, null),
      run(
        51008148303,
        "0d4829edd60cf170642f614d7d49ea962911da14",
        AFFECTED_REQUEST_TITLE,
        "success",
      ),
      run(
        50971144134,
        "300e6b52591c347e4315efd667c0f960c657619b",
        AFFECTED_REQUEST_TITLE,
        "failure",
      ),
    ];
    const failed1665 = {
      50971144134: [
        job("Manual request · Phone checks (job 2 of 11: iPhone, iPhone Duo)", "failure"),
      ],
    };
    expect(await repeatRefusal("phone", draw, 51155849842, jobsOf(failed1665))).toBeUndefined();
    expect((await repeatRefusal("phone", draw, 51008148303, jobsOf(failed1665)))?.run.id).toBe(
      50971144134,
    );
  });

  it("lets a request through on a branch whose only failures named parts", async () => {
    // tmp/check-phone-full-screen-diag's runs 1683 to 1699 all named parts.
    const diag = [
      run(51068097917, "e269bc0870cce7f2a06615562648ff33e43684c4", "phone", "success"),
      run(51065341751, "37193f334bd78f5e5e31a8171ea1cbcb9ee8d934", "phone", "failure"),
      run(51062110512, "32d89c24ee4bc06341c4bde8b537ac0f322b074e", "phone", "failure"),
    ];
    expect(await repeatRefusal("phone", diag, 51070000000, jobsOf({}))).toBeUndefined();
  });
});

describe("a tmp/ branch's repeat whole Android request", () => {
  // tmp/check-phone-full-screen-cards's Android runs: 2296 (51005199140) failed, 2299 (51009395637) was cancelled, and
  // 2300 (51011721908) repeated the affected request.
  const runs = [
    run(51011721908, "2fc85704af4c634e228d1499b9b149351c65f59d", ANDROID_AFFECTED, null),
    run(51009395637, "bd852b10138399a46750bf2223de0d67fd902407", ANDROID_AFFECTED, "cancelled"),
    run(51005199140, "aa81405f505e3e9001abd2cd8d3b62157e3da3cb", ANDROID_AFFECTED, "failure"),
  ];
  const jobs2296 = [
    job("Manual request · Choose the Android journeys (Linux)", "success"),
    job("Manual request · Android build, JVM tests and pictures (Linux)", "failure"),
    ...[5, 6, 9, 2, 11].map((n) =>
      job(`Manual request · Android journeys (emulator; job ${n}/22)`, "failure"),
    ),
    job("Manual request · Android journeys (emulator; job 17/22)", "success"),
  ];

  it("passes over the cancelled run and refuses 2300, naming the first four failed jobs and how many more", async () => {
    const refusal = await repeatRefusal(
      "android",
      runs,
      51011721908,
      jobsOf({ 51005199140: jobs2296 }),
    );
    expect(refusal?.run.id).toBe(51005199140);
    expect(refusal?.failed).toHaveLength(6);
    const lines = refusalLines("android", refusal!, "infinitary-labs/infinitary-apps");
    expect(lines[0]).toBe(
      "This tmp/ branch's last whole android request, run 51005199140 at aa81405f50, failed in: " +
        "Manual request · Android build, JVM tests and pictures (Linux); Manual request · Android journeys (emulator; job 5/22); " +
        "Manual request · Android journeys (emulator; job 6/22); Manual request · Android journeys (emulator; job 9/22); " +
        "and 2 more jobs.",
    );
    expect(lines[1]).toContain('{"parts":"<the failed part>"}');
    expect(lines[1]).not.toContain("device");
  });

  it("reads a phone run's title as no Android request", async () => {
    const mixed = [
      run(
        51005194953,
        "aa81405f505e3e9001abd2cd8d3b62157e3da3cb",
        AFFECTED_REQUEST_TITLE,
        "failure",
      ),
    ];
    expect(await repeatRefusal("android", mixed, 51011721908, jobsOf({}))).toBeUndefined();
  });
});

describe("the titles and the guard step in phone.yml and android.yml", () => {
  const title = (check: Check, inputs: Record<string, unknown>) => {
    const defaults =
      check === "phone"
        ? { parts: "", device: "", evidence_run: "", waits: false, tools: false, affected: false }
        : { parts: "", affected: false, journeys: true };
    return workflowValue(workflows[check]["run-name"], {
      github: { event_name: "workflow_dispatch" },
      inputs: { ...defaults, ...inputs },
    });
  };
  const guard = (check: Check) =>
    requestJob(check).steps.find((step) => step.id === "repeat-guard")!;
  const runsGuard = (check: Check, ref: string, inputs: Record<string, unknown>) =>
    jobStarts(
      guard(check).if ?? "",
      { github: { event_name: "workflow_dispatch", ref }, inputs },
      {
        success: true,
        failure: false,
        always: true,
        cancelled: false,
      },
    );

  it("titles every phone request of no named parts as a whole request the guard reads", () => {
    expect(title("phone", { affected: true })).toBe(AFFECTED_REQUEST_TITLE);
    expect(title("phone", {})).toBe(PHONE_WHOLE);
    expect(title("phone", { affected: true, device: "iphone" })).toBe(PHONE_WHOLE);
    for (const inputs of [
      { parts: "cards" },
      { waits: true },
      { tools: true },
      { evidence_run: "51005194953" },
    ])
      expect(title("phone", inputs), JSON.stringify(inputs)).toBe("phone");
  });

  it("titles every Android request of no named parts that runs journeys as a whole request", () => {
    expect(title("android", { affected: true })).toBe(ANDROID_AFFECTED);
    expect(title("android", {})).toBe(ANDROID_WHOLE);
    for (const inputs of [
      { parts: "cards" },
      { parts: "play-listing" },
      { journeys: false },
      { affected: true, journeys: false },
    ])
      expect(title("android", inputs), JSON.stringify(inputs)).toBe("android");
  });

  it("runs the guard only for a tmp/ branch's request of no named parts", () => {
    for (const check of ["phone", "android"] as const) {
      expect(
        runsGuard(check, "refs/heads/tmp/check-phone-full-screen-cards", {
          affected: true,
          parts: "",
        }),
        check,
      ).toBe(true);
      expect(
        runsGuard(check, "refs/heads/tmp/check-phone-full-screen-cards", { parts: "" }),
        check,
      ).toBe(true);
      expect(
        runsGuard(check, "refs/heads/tmp/check-phone-full-screen-cards", {
          affected: true,
          parts: "cards",
        }),
        check,
      ).toBe(false);
      expect(
        runsGuard(check, "refs/heads/inf/app-change-cards-read-nearly-full-screen-on-the-a072", {
          affected: true,
          parts: "",
        }),
        check,
      ).toBe(false);
      expect(runsGuard(check, "refs/heads/main", { parts: "" }), check).toBe(false);
      expect(guard(check).env).toMatchObject({ CHECK: check });
    }
    for (const inputs of [{ waits: true }, { tools: true }, { evidence_run: "51005194953" }])
      expect(
        runsGuard("phone", "refs/heads/tmp/a", { parts: "", ...inputs }),
        JSON.stringify(inputs),
      ).toBe(false);
  });

  it("guards before the chooser, with a token that may read the branch's runs", () => {
    for (const check of ["phone", "android"] as const) {
      const steps = requestJob(check).steps;
      const chooser = steps.findIndex(
        (step) => step.id === (check === "phone" ? "request-select" : "choose"),
      );
      expect(steps.indexOf(guard(check))).toBeLessThan(chooser);
      expect(requestJob(check).permissions).toMatchObject({ actions: "read" });
    }
  });
});
