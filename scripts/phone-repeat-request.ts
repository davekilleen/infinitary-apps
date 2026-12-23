import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AFFECTED_REQUEST_TITLE } from "./phone-last-pass.ts";

/**
 * Fix 4 of the Dec 22 daily velocity review (the captain's pick "Repo rule: phone requests refuse a repeat whole
 * request after a failure"): on a `tmp/` branch, a phone or Android request of no named parts is refused when the
 * branch's newest such request failed in its check jobs, since a retry after a repair names only the failed part and
 * device, and one with nothing to repair reruns the failed jobs (docs/testing.md, "A retry after a failed phone
 * request"). A task's own branch keeps its whole run at the final version, so the guard reads `tmp/` branches alone.
 *
 * `run-name` in each workflow gives a request of no named parts one of these titles, so one list of the branch's runs
 * finds them; a request of named parts, wait clocks, tools or the build alone keeps the workflow's own name.
 */
export const WHOLE_REQUEST_TITLES = {
  phone: [AFFECTED_REQUEST_TITLE, "phone · whole request"],
  android: ["android · affected request", "android · whole request"],
} as const;

export type Check = keyof typeof WHOLE_REQUEST_TITLES;

// The jobs that only check or record a request: their failure is a refused or unreadable request, never a part that
// failed, so a run that failed in them alone is passed over.
const REQUEST_JOBS: Record<Check, readonly string[]> = {
  phone: ["Check phone check request", "Replace an older request of the same phone check"],
  android: ["Choose the Android journeys (Linux)", "Replace an older request of the same Android check"],
};

export type RequestRun = {
  id: number;
  head_sha: string;
  display_title: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
};
export type RunJob = { name: string; conclusion: string | null; html_url?: string };
export type Refusal = { run: RequestRun; failed: RunJob[] };

const FAILED = new Set(["failure", "timed_out"]);

/**
 * The newest whole request among `runs` that started before the run `current` and ended in a pass or in a failed check
 * job: a refusal when it failed, undefined when it passed or none is found. Cancelled runs and runs that failed only in
 * a request job are passed over, so a refused repeat leaves the earlier failure in force.
 */
export async function repeatRefusal(
  check: Check,
  runs: readonly RequestRun[],
  current: number,
  readJobs: (run: number) => Promise<readonly RunJob[]>,
): Promise<Refusal | undefined> {
  const titles: readonly string[] = WHOLE_REQUEST_TITLES[check];
  const earlier = runs
    .filter((run) => run.id < current && run.status === "completed" && titles.includes(run.display_title))
    .sort((a, b) => b.id - a.id);
  for (const run of earlier) {
    if (run.conclusion === "success") return undefined;
    if (!FAILED.has(run.conclusion ?? "")) continue;
    const failed = (await readJobs(run.id)).filter(
      (job) => FAILED.has(job.conclusion ?? "") && !REQUEST_JOBS[check].some((name) => job.name.endsWith(`· ${name}`)),
    );
    if (failed.length) return { run, failed };
  }
  return undefined;
}

const SHOWN_JOBS = 4;

/** The refusal's words: the failed run and jobs, then the two retries the rule allows. */
export function refusalLines(check: Check, refusal: Refusal, repository: string): string[] {
  const { run, failed } = refusal;
  const shown = failed.slice(0, SHOWN_JOBS).map((job) => job.name).join("; ");
  const named = failed.length > SHOWN_JOBS ? `${shown}; and ${failed.length - SHOWN_JOBS} more jobs` : shown;
  const retry = check === "phone"
    ? '`{"parts":"<the failed part>","device":"<the device it failed on>"}`'
    : '`{"parts":"<the failed part>"}`';
  return [
    `This tmp/ branch's last whole ${check} request, run ${run.id} at ${run.head_sha.slice(0, 10)}, failed in: ${named}.`,
    `After a repair, request only the failed part with ${retry}; its job log names the part.`,
    `With nothing to repair, rerun that run's failed jobs: POST /repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs.`,
    "The whole selection runs once at the final version on the task's own branch (docs/testing.md, \"A retry after a failed phone request\").",
  ];
}

// The request job waits on these reads before a phone Mac or an emulator is taken, so they end within this many seconds.
const DEADLINE_MS = 20_000;
const MAX_FAILED_READS = 5;

async function main(): Promise<void> {
  const env = process.env;
  const check = env.CHECK as Check;
  if (!(check in WHOLE_REQUEST_TITLES)) throw new Error(`Unknown check: ${env.CHECK}`);
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const repository = env.GITHUB_REPOSITORY ?? "";
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const read = async <T>(path: string): Promise<T> => {
    const answer = await fetch(`${api}/repos/${repository}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(env.RUNS_TOKEN ? { Authorization: `Bearer ${env.RUNS_TOKEN}` } : {}),
      },
      signal,
    });
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for ${path}`);
    return (await answer.json()) as T;
  };
  let refusal: Refusal | undefined;
  try {
    const query = new URLSearchParams({ branch: env.BRANCH ?? "", event: "workflow_dispatch", per_page: "100" });
    const { workflow_runs } = await read<{ workflow_runs: RequestRun[] }>(`/actions/workflows/${check}.yml/runs?${query}`);
    let reads = 0;
    refusal = await repeatRefusal(check, workflow_runs, Number(env.GITHUB_RUN_ID), async (run) => {
      if (++reads > MAX_FAILED_READS) return [];
      return (await read<{ jobs: RunJob[] }>(`/actions/runs/${run}/jobs?filter=latest&per_page=100`)).jobs;
    });
  } catch (error) {
    // An unread record refuses nothing: the request runs, as it did before this guard.
    console.log(`::warning title=Earlier requests unread::Could not read this branch's ${check} runs (${(error as Error).message}), so this request runs.`);
    return;
  }
  if (!refusal) return;
  const lines = refusalLines(check, refusal, repository);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
  console.log(`::error title=Repeat whole request refused::${lines.join(" ")}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
