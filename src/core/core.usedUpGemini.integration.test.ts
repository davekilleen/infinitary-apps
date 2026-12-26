import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { CLAUDE_PROVIDER_ID, runAntigravityMultiAccount } from "@shared/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  seedAccountRegistry,
  seedAccountRoot,
  seedAccountStore,
} from "../../tests/e2e/accountFixtures";
import { ANTIGRAVITY_ONE_ACCOUNT, agyHome, standInAgy } from "../../tests/e2e/agyStandIn";
import {
  claudeOwnFolderHome,
  writeClaudeModelListing,
  writeMockClaudeClient,
} from "../../tests/e2e/mockClaudeClient";
import type { AgyCommandScenario } from "../../tests/helpers/agyCommandStandIn";
import type { AgyStep } from "../../tests/helpers/agyStandIn";
import { answerText, startStubApi, type StubApi } from "../../tests/helpers/anthropicDialect";
import { fakeHost } from "../../tests/helpers/bootedCore";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { AntigravitySession } from "./antigravity/antigravitySession";
import { ClaudeRollingSession } from "./claude/claudeRollingSession";
import { type Core, startCore } from "./index";
import { catalogRefreshesSettled } from "./pi/modelRuntime";
import { git } from "./workspace/git";
import { seedProject } from "./workspace/seedProject";

vi.mock("./utilityQos", async (importOriginal) =>
  (await import("../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * Intent: work assigned to a model whose allowance has run out moves on to
 * another model that has room now (docs/quota.md, "Which account serves").
 * The whole core on a scratch home with two subscriptions:
 * Antigravity, played by the stand-in program, whose Gemini five-hour limit
 * runs out while its weekly limit has room, and Claude, whose allowance a
 * local server answers.
 */

const HOUR = 60 * 60_000;
const GEMINI_ACCOUNT = "acct_gemini";
const CLAUDE_ACCOUNT = "acct_claude";
const SPENT: AgyStep[] = [{ errorStep: "5-hour usage limit reached" }];
const MODELS = [
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
];
const WAIT = { timeout: 30_000, interval: 50 };

// The report prints whole seconds.
const ahead = (ms: number) => Math.floor(Date.now() / 1000) * 1000 + ms;
const printed = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");

/** The captured usage report, its weekly limits with room, and Gemini's five-hour limit as given. */
function usageReport(fiveHour: { left: number; resetsAt: number }): string {
  const report = JSON.parse(readFileSync("tests/fixtures/antigravity/usage-report.json", "utf8"));
  const [gemini, others] = report.command.data.groups;
  gemini.buckets[0].remaining_fraction = 0.7987;
  gemini.buckets[0].reset_time = printed(ahead(134 * HOUR));
  gemini.buckets.push({
    id: "gemini-5h",
    name: "Five Hour Limit Remaining",
    window: "5h",
    remaining_fraction: fiveHour.left,
    reset_time: printed(fiveHour.resetsAt),
  });
  others.buckets[0].remaining_fraction = 0.5;
  others.buckets[0].reset_time = printed(ahead(163 * HOUR));
  return JSON.stringify(report);
}

let core: Core;
let claudeUsage: Server;
let claudeTurns: StubApi;
let agy: ReturnType<typeof standInAgy>;
let resetsAt: number;

let providerExits: Map<Promise<void>, string>;

function trackProviderExits(): void {
  const exits = new Map<Promise<void>, string>();
  providerExits = exits;
  const disposeAgy = AntigravitySession.prototype.dispose;
  const disposeClaude = ClaudeRollingSession.prototype.dispose;
  vi.spyOn(AntigravitySession.prototype, "dispose").mockImplementation(function (
    this: AntigravitySession,
  ) {
    exits.set(this.closed(), "Antigravity");
    disposeAgy.call(this);
  });
  vi.spyOn(ClaudeRollingSession.prototype, "dispose").mockImplementation(function (
    this: ClaudeRollingSession,
  ) {
    exits.set(this.closed(), "Claude");
    disposeClaude.call(this);
  });
}

const play = (fiveHourLeft: number, turns = [SPENT, SPENT]): AgyCommandScenario => {
  const stdout = usageReport({ left: fiveHourLeft, resetsAt });
  return {
    acp: {
      tier: "Google AI Ultra",
      models: MODELS,
      currentModel: "gemini-4-carbon",
      thoughtLevels: ["high", "medium", "low"],
      turns,
    },
    print: { stdout, exit: 0 },
    usage: { stdout, exit: 0 },
  };
};

/** Every turn the program was sent, each spent on the used-up account. */
const geminiTurns = () => agy.log().filter((entry) => entry.method === "session/prompt").length;

/** Boots with Gemini's five-hour limit read as 30% left, then spent for every later turn and report. */
async function bootUsedUp(initial = 0.3, resetAfter = 2 * HOUR): Promise<void> {
  trackProviderExits();
  runAntigravityMultiAccount(false);
  resetsAt = ahead(resetAfter);
  const home = scratchDir("infinitary-used-up-gemini-");
  seedAccountRoot(home);
  seedAccountStore(home, ANTIGRAVITY_PROVIDER_ID, GEMINI_ACCOUNT);
  seedAccountStore(home, CLAUDE_PROVIDER_ID, CLAUDE_ACCOUNT);
  seedAccountRegistry(
    home,
    [
      {
        id: GEMINI_ACCOUNT,
        providerId: ANTIGRAVITY_PROVIDER_ID,
        kind: "subscription_oauth",
        label: "Gemini",
        enabled: true,
        createdAt: 1,
      },
      {
        id: CLAUDE_ACCOUNT,
        providerId: CLAUDE_PROVIDER_ID,
        kind: "subscription_oauth",
        label: "Claude",
        enabled: true,
        createdAt: 2,
      },
    ],
    { [ANTIGRAVITY_PROVIDER_ID]: GEMINI_ACCOUNT },
  );
  agy = standInAgy(play(initial));
  agyHome(agy)(home);
  claudeOwnFolderHome(home)(home);
  const listing = join(home, "claude-models.json");
  writeClaudeModelListing(listing, [
    { value: "claude-opus-5-5", displayName: "Opus 5.5" },
    { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
    { value: "claude-haiku-5-5", displayName: "Haiku 5.5" },
  ]);
  claudeTurns = await startStubApi();
  claudeTurns.answer((request, response) => answerText(request, response, "I read the note."));
  // A redirected task gets a real turn; the catalog-only client never answers it.
  const client = writeMockClaudeClient(home, {
    listModelsFile: listing,
    turns: { baseUrl: claudeTurns.url, credential: "subscription", maxRetries: 0 },
  });
  claudeUsage = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        five_hour: { utilization: 31, resets_at: printed(ahead(2 * HOUR)) },
        seven_day: { utilization: 75, resets_at: printed(ahead(75 * HOUR)) },
      }),
    );
  });
  await new Promise<void>((resolve) => claudeUsage.listen(0, "127.0.0.1", resolve));
  const { port } = claudeUsage.address() as AddressInfo;
  vi.stubEnv("HOME", home);
  vi.stubEnv("CFFIXED_USER_HOME", home);
  vi.stubEnv("INFINITARY_CLAUDE_CLI", client);
  vi.stubEnv("INFINITARY_CLAUDE_USAGE_URL", `http://127.0.0.1:${port}/usage`);
  vi.stubEnv("INFINITARY_STARTERS_URL", "http://127.0.0.1:9/infinitary-starters.json");
  vi.stubEnv("PI_OFFLINE", "1");
  for (const [name, value] of Object.entries(ANTIGRAVITY_ONE_ACCOUNT)) vi.stubEnv(name, value);
  core = await startCore(fakeHost(home).host);
  // Opening Subscriptions reads the program's report and the models it offers.
  await core.dispatch("inf:quota:opened", []);
  await core.dispatch("inf:quota:refresh", []);
  await vi.waitFor(() => {
    const read = core.services.quota
      .latestModels()
      ?.models.filter((model) => model.effectivePercentRemaining !== undefined)
      .map((model) => model.id);
    const offered = core.services.vault.availableModels().map((model) => model.id);
    for (const ids of [read, offered])
      expect(ids).toEqual(expect.arrayContaining(["gemini-4-neon", "claude-sonnet-5-5"]));
  }, WAIT);
  writeFileSync(agy.scenarioPath, JSON.stringify(play(0)));
}

function commission(title: string, named?: string, repoId?: string) {
  return core.services.supervisor.intake.commission({
    title,
    intent: { goal: `${title}.`, userWords: title },
    ...(repoId ? { repoId } : {}),
    shape: {
      kind: "research",
      intelligence: "medium",
      ...(named ? { override_model_id: named } : {}),
    },
  });
}

/** Starts a task the router puts on Gemini, whose turn meets the spent limit and holds its models. */
async function refuseOnGemini(): Promise<void> {
  const { taskId, started } = await commission("Read the first note");
  await started;
  await vi.waitFor(
    () =>
      expect(
        core.services.tasks.eventsOfKinds(taskId, ["failed"]).map((event) => event.data),
      ).toMatchObject([{ cutOff: { class: "no_headroom", resetsAt } }]),
    WAIT,
  );
  const held = core.services.vault.modelHolds.standing(GEMINI_ACCOUNT).map((hold) => hold.model);
  expect(held.sort()).toEqual(MODELS.map((model) => model.id).sort());
}

const modelOf = (taskId: string) => core.services.tasks.get(taskId)?.model ?? "";

/** The provider of each routing choice the task was given, oldest first. */
const routedTo = (taskId: string) =>
  core.services.recordDatabase
    .prepare("SELECT provider FROM decisions WHERE kind = 'routing' AND task_id = ? ORDER BY id")
    .all(taskId)
    .map((row) => (row as { provider: string }).provider);

async function waitForProviderExits(exits: Map<Promise<void>, string>): Promise<void> {
  if (!exits.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map(exits);
  try {
    await Promise.race([
      Promise.all([...pending.keys()].map((exit) => exit.then(() => pending.delete(exit)))),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Provider still open after fixture disposal: ${[...pending.values()].join(", ")}`,
            ),
          );
        }, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

afterEach(async () => {
  try {
    await core?.dispose();
    // The app's quit is bounded; the test still owns every child it launched.
    await waitForProviderExits(providerExits);
    await core?.services.workspace.poolSettled();
    await core?.services.workspace.deletionsSettled();
    await catalogRefreshesSettled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runAntigravityMultiAccount(true);
    await Promise.all([
      claudeTurns?.close(),
      claudeUsage && new Promise((resolve) => claudeUsage.close(resolve)),
    ]);
  }
});

describe("new work after a turn found Gemini's five-hour limit spent", () => {
  it("starts on a model with allowance, spending no turn on the held ones", async () => {
    await bootUsedUp();
    await refuseOnGemini();
    const spent = geminiTurns();

    const { taskId, started } = await commission("Read the second note");
    await started;

    expect(modelOf(taskId)).toMatch(/^anthropic-claude\//);
    expect(geminiTurns()).toBe(spent);
    await vi.waitFor(() => expect(core.services.tasks.get(taskId)?.activity).toBe("idle"), WAIT);
    expect(core.services.tasks.eventsOfKinds(taskId, ["failed"])).toEqual([]);
    expect(claudeTurns.requests.some(({ raw }) => raw.includes("Read the second note"))).toBe(true);
  }, 90_000);

  // The start chose Gemini, then waited for its working copy while another
  // task's turn found the limit spent.
  it("moves a start that chose Gemini before the limit was found spent", async () => {
    await bootUsedUp();
    const { workspace } = core.services;
    const make = workspace.createTaskWorktree.bind(workspace);
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late = "";
    vi.spyOn(workspace, "createTaskWorktree").mockImplementation(async (...args) => {
      if (!late) {
        late = args[0];
        await released;
      }
      return make(...args);
    });
    const { started } = await commission("Read the late note");
    await vi.waitFor(() => expect(routedTo(late)).toEqual([ANTIGRAVITY_PROVIDER_ID]), WAIT);
    await refuseOnGemini();
    const spent = geminiTurns();

    release();
    await started;

    await vi.waitFor(() => expect(modelOf(late)).toMatch(/^anthropic-claude\//), WAIT);
    expect(routedTo(late)).toEqual([ANTIGRAVITY_PROVIDER_ID, CLAUDE_PROVIDER_ID]);
    expect(core.services.tasks.eventsOfKinds(late, ["failed"])).toEqual([]);
    expect(geminiTurns()).toBe(spent);
    await vi.waitFor(() => expect(core.services.tasks.get(late)?.activity).toBe("idle"), WAIT);
    expect(claudeTurns.requests.some(({ raw }) => raw.includes("Read the late note"))).toBe(true);
  }, 90_000);

  // INA-121: an allowance retry must not discard a task's edits or local commits.
  it.each(["reused", "fresh"] as const)(
    "keeps edits and the local branch in a %s copy when the model is held",
    async (copy) => {
      await bootUsedUp();
      const { workspace } = core.services;
      const make = workspace.createTaskWorktree.bind(workspace);
      let ready!: (copy: Awaited<ReturnType<typeof make>>) => void;
      const made = new Promise<Awaited<ReturnType<typeof make>>>((resolve) => {
        ready = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(workspace, "createTaskWorktree").mockImplementationOnce(async (...args) => {
        const first = await make(...args);
        ready(first);
        await released;
        return copy === "reused" ? make(...args) : first;
      });
      const { taskId, started } = await commission("Read the checked-out note");
      const { cwd, branch, repoDir } = await made;
      let head: string;
      try {
        writeFileSync(join(cwd, "notes.txt"), "Review the release checklist.\n");
        await git(cwd, ["add", "notes.txt"]);
        await git(cwd, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "Add release notes",
        ]);
        head = await git(cwd, ["rev-parse", "HEAD"]);
        writeFileSync(
          join(cwd, "notes.txt"),
          "Review the release checklist.\nConfirm the package version.\n",
        );
        await refuseOnGemini();
      } finally {
        release();
      }
      await started;
      await vi.waitFor(() => expect(modelOf(taskId)).toMatch(/^anthropic-claude\//), WAIT);
      expect(await git(repoDir, ["rev-parse", `refs/heads/${branch}`])).toBe(head);
      await vi.waitFor(
        () => expect(core.services.tasks.get(taskId)?.shape?.held_start_copy).toBeUndefined(),
        WAIT,
      );
      expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe(
        "Review the release checklist.\nConfirm the package version.\n",
      );
    },
    90_000,
  );

  // INA-123: failures on either side of session open and a new Runs on preference do not give up a held copy.
  it.each([
    { scenario: "open fails", changePreference: false, failsAfterOpen: false },
    { scenario: "the brief fails after open", changePreference: false, failsAfterOpen: true },
    {
      scenario: "the project changes where new work runs",
      changePreference: true,
      failsAfterOpen: false,
    },
  ])(
    "reuses the held home copy when $scenario",
    async ({ changePreference, failsAfterOpen }) => {
      await bootUsedUp(0.3, 4 * 60_000);
      const { recordDatabase, repos, workspace, supervisor, tasks, vault } = core.services;
      const project = changePreference
        ? seedProject(recordDatabase, {
            id: "release-notes",
            name: "Release notes",
            path: await workspace.ensureDefaultRepo(),
            setupKind: "init",
            runsOn: null,
          })
        : undefined;
      const make = workspace.createTaskWorktree.bind(workspace);
      let made!: (copy: Awaited<ReturnType<typeof make>>) => void;
      const prepared = new Promise<Awaited<ReturnType<typeof make>>>((resolve) => {
        made = resolve;
      });
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const createCopy = vi
        .spyOn(workspace, "createTaskWorktree")
        .mockImplementationOnce(async (...args) => {
          const copy = await make(...args);
          made(copy);
          await paused;
          return copy;
        });
      const named = `${ANTIGRAVITY_PROVIDER_ID}/gemini-4-neon`;
      const { taskId, started } = await commission("Read the prepared note", named, project?.id);
      const { cwd, branch, repoDir } = await prepared;
      const file = join(cwd, "release-checklist.txt");
      const unpublished = "Confirm the package version before publishing.\n";
      const head = await git(cwd, ["rev-parse", "HEAD"]);
      try {
        writeFileSync(file, unpublished);
        await refuseOnGemini();
      } finally {
        resume();
      }
      await started;
      expect(tasks.get(taskId)).toMatchObject({
        status: "open",
        deviceId: null,
        workspaceState: "present",
        branch,
        worktreeDir: cwd,
      });
      if (project) expect(repos.setRunsOn(project.id, "build-worker").runsOn).toBe("build-worker");
      const failure = failsAfterOpen
        ? "The brief could not be saved."
        : "The model client could not launch.";
      const reopen = vi.spyOn(supervisor.sessions, "openCrewmate");
      const commitBrief = tasks.capture.commitBrief.bind(tasks.capture);
      const commit = vi.spyOn(tasks.capture, "commitBrief");
      if (failsAfterOpen) {
        writeFileSync(agy.scenarioPath, JSON.stringify(play(0, [[{ say: "Read the note." }]])));
        commit.mockImplementationOnce((id, captainStart, enqueue) =>
          commitBrief(id, captainStart, (crewAnswer) => {
            enqueue(crewAnswer);
            throw new Error(failure);
          }),
        );
      } else {
        reopen.mockRejectedValueOnce(new Error(failure));
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(resetsAt);
      try {
        if (failsAfterOpen) vault.tryPastSpent(GEMINI_ACCOUNT);
        await supervisor.starts.dispatchQueuedTask(taskId);
        expect(reopen.mock.calls[0]?.[1].cwd).toBe(cwd);
        if (failsAfterOpen) {
          await expect(reopen.mock.results[0]?.value).resolves.toBeDefined();
          expect(commit).toHaveBeenCalledOnce();
        }
        expect(tasks.get(taskId)).toMatchObject({
          status: "open",
          workspaceState: "present",
          branch,
          worktreeDir: cwd,
          startNotice: expect.stringContaining(failure),
          shape: { held_start_copy: { fromSource: false } },
        });
        if (failsAfterOpen) {
          await supervisor.starts.dispatchQueuedTask(taskId, { requested: { by: "captain" } });
          expect(reopen.mock.calls[1]?.[1].cwd).toBe(cwd);
          await vi.waitFor(() => {
            const saved = tasks.get(taskId);
            expect(saved).toMatchObject({ status: "active", branch, worktreeDir: cwd });
            expect(saved?.shape?.held_start_copy).toBeUndefined();
          }, WAIT);
          expect(createCopy.mock.calls.filter(([id]) => id === taskId)).toHaveLength(1);
        }
        expect(readFileSync(file, "utf8")).toBe(unpublished);
        expect(await git(repoDir, ["rev-parse", `refs/heads/${branch}`])).toBe(head);
      } finally {
        clock.mockRestore();
        commit.mockRestore();
        reopen.mockRestore();
      }
    },
    90_000,
  );

  // INA-123: a cached zero from the previous Antigravity cycle cannot block a named start.
  it("starts the named model after the clock alone reaches its five-hour reset", async () => {
    await bootUsedUp(0, 4 * 60_000);
    const named = `${ANTIGRAVITY_PROVIDER_ID}/gemini-4-neon`;
    const { taskId, started } = await commission("Read the release note", named);
    await started;
    expect(core.services.tasks.get(taskId)).toMatchObject({
      status: "open",
      shape: { placement_wait: { kind: "model" } },
    });
    expect(geminiTurns()).toBe(0);
    const observed = () =>
      core.services.quota.latest()?.providers.find((row) => row.accountId === GEMINI_ACCOUNT);
    const before = observed();
    expect(before?.windows).toContainEqual(
      expect.objectContaining({
        id: "model:gemini:5h",
        percentRemaining: 0,
        resetsAtMs: resetsAt,
      }),
    );
    writeFileSync(agy.scenarioPath, JSON.stringify(play(0, [[{ say: "Read the note." }]])));
    const clock = vi.spyOn(Date, "now").mockReturnValue(resetsAt);
    try {
      await core.services.supervisor.starts.dispatchQueuedTask(taskId);
      await vi.waitFor(() => expect(geminiTurns()).toBe(1), WAIT);
      expect(modelOf(taskId)).toBe(named);
      expect(observed()).toEqual(before);
    } finally {
      clock.mockRestore();
    }
  }, 90_000);

  // The captain's own pick of a model outranks the move (docs/routing.md, "the captain's ask").
  it("waits for a named Gemini model instead of moving to another", async () => {
    await bootUsedUp();
    await refuseOnGemini();
    const spent = geminiTurns();

    const { taskId, started } = await commission(
      "Read the named note",
      `${ANTIGRAVITY_PROVIDER_ID}/gemini-4-neon`,
    );
    await started;

    expect(core.services.tasks.get(taskId)).toMatchObject({
      status: "open",
      startPolicy: "when-ready",
      shape: { placement_wait: { kind: "model" } },
    });
    expect(geminiTurns()).toBe(spent);
  }, 90_000);
});
