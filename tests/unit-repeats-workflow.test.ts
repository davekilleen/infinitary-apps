import { describe, expect, it } from "vitest";
import { TEST_GROUPS } from "../scripts/check-lanes.mjs";
import { loadYamlFile, workflowValue } from "./helpers/releaseWorkflows.ts";

type Job = { if?: string; strategy?: { matrix?: { shard?: number[] } } };
const jobs = loadYamlFile(".github/workflows/ci.yml").jobs as Record<string, Job>;
// A request runs the sweeps only when it sets ci.yml's `sweep` input. The
// code checks count one part of the tests a change reaches, so the job for
// parts past the ones that start at once starts nothing
// (release-workflows-pr-checks.test.ts holds a wider change's, INF-5493).
const needs = { "code-checks": { outputs: { "reach-parts": "" } } };
const selected = (event: string, sweep = event !== "pull_request") =>
  Object.entries(jobs)
    .filter(
      ([, job]) =>
        job.if === undefined ||
        workflowValue(job.if, { github: { event_name: event }, inputs: { sweep }, needs }) === true,
    )
    .map(([name]) => name)
    .sort();

// The captain's INF-2273 ruling supersedes INF-2203's CI repeat shards:
// edited unit files get ordinary coverage plus two more locally, so PR CI
// adds no repeat job; its build check runs each edited file once (INF-3690's
// gap 3). Round counts and that selection belong to unit-repeats.test.ts.
describe("PR CI leaves edited-unit rounds to local proof", () => {
  it("selects only the retained baseline jobs for a pull request", () => {
    // INF-2234's independently approved main change also keeps probe sweeps off PRs.
    // INF-2915's plan leaves one pull request job: the startup fixtures leave
    // the pull request and the critical path runs inside the build check;
    // it runs no unit cohort.
    // INF-5577's review split that job into three side by side, and
    // INF-7808's velocity review moved every browser test into a fourth.
    // INF-8593's velocity review starts the later parts beside them; each
    // ends at once when the change needs fewer.
    expect(selected("pull_request")).toEqual([
      "browser-tests",
      "build",
      "code-checks",
      "reached-tests",
      "reached-tests-parts",
    ]);
  });

  it("selects only the code and build jobs for a request that does not ask for the sweep", () => {
    expect(selected("workflow_dispatch", false)).toEqual(["build", "code-checks"]);
  });

  it.each([
    ["push", ["browser-tests", "journeys-list", "reached-tests", "reached-tests-parts"]],
    ["workflow_dispatch", []],
  ])("preserves full ordinary cohorts on %s, without repeat jobs", (event, reached) => {
    expect(selected(event)).toEqual(
      ["build", "code-checks", "integration-tests", "probe-tests", ...reached, "unit-tests"].sort(),
    );
    // A request's integration groups are the swept batch's (INF-11196): two
    // left one past its time limit on GitHub's hosted Ubuntu.
    expect(jobs["integration-tests"]?.strategy?.matrix?.shard).toEqual(
      TEST_GROUPS.filter(({ tests }) => tests === "Integration tests").map(({ shard }) => shard),
    );
  });
});

// INF-16142's fix 3: bf9c0f3b05 broke readPolicy.registry.integration.test.ts,
// which only windows.yml's tests job runs, and its branch check passed with the
// file's Windows cases skipped on Linux. A pushed branch's check now runs the
// Windows-only tests its change reaches through that job alone.
describe("the branch check's Windows-only tests", () => {
  type Step = {
    id?: string;
    name?: string;
    if?: string;
    run?: string;
    env?: Record<string, string>;
  };
  type CallJob = Job & {
    needs?: string;
    uses?: string;
    with?: Record<string, string>;
    steps?: Step[];
  };
  const ci = jobs as Record<string, CallJob>;
  const windows = loadYamlFile(".github/workflows/windows.yml").jobs as Record<string, CallJob>;
  const listed = (result: string, tests: string) => ({
    github: { event_name: "push" },
    needs: { "journeys-list": { result, outputs: { "windows-tests": tests } } },
  });
  const registry = "src/core/policy/readPolicy.registry.integration.test.ts";

  it("lists them in the journeys list job and calls windows.yml with that list", () => {
    const step = ci["journeys-list"]?.steps?.find((found) => found.id === "windows-tests");
    expect(step?.run).toBe('node scripts/unit-repeats.ts --reach --base "$CHANGE_BASE" --windows');
    const call = ci["windows-tests"];
    expect(call?.needs).toBe("journeys-list");
    expect(call?.uses).toBe("./.github/workflows/windows.yml");
    expect(workflowValue(call?.with?.tests ?? "", listed("success", registry))).toBe(registry);
    expect(workflowValue(call?.if ?? "", listed("success", registry))).toBe(true);
    expect(workflowValue(call?.if ?? "", listed("success", ""))).toBe(false);
    expect(workflowValue(call?.if ?? "", listed("failure", registry))).toBe(false);
  });

  const tests = windows.tests?.steps ?? [];
  const fixed = tests.filter((step) => /vitest run \S+\.test\.tsx?$/.test(step.run ?? ""));
  const named = tests.find((step) => step.env?.TESTS !== undefined);

  it("runs only the named files and builds nothing when a call names them", () => {
    const call = { inputs: { tests: registry } };
    expect(workflowValue(windows.build?.if ?? "", call)).toBe(false);
    expect(fixed.length).toBeGreaterThan(0);
    for (const step of fixed) expect(workflowValue(step.if ?? "true", call), step.name).toBe(false);
    expect(workflowValue(named?.if ?? "", call)).toBe(true);
  });

  it.each([
    ["a batch's call", { inputs: { tests: "" } }],
    ["a request by hand", { inputs: {} }],
  ])("runs every fixed test and the build for %s", (_kind, call) => {
    expect(workflowValue(windows.build?.if ?? "", call)).toBe(true);
    for (const step of fixed) expect(workflowValue(step.if ?? "true", call), step.name).toBe(true);
    expect(workflowValue(named?.if ?? "", call)).toBe(false);
  });

  it("holds the journeys hold until it passes", () => {
    expect((ci["hold-for-journeys"] as { needs?: string[] }).needs).toContain("windows-tests");
  });
});
