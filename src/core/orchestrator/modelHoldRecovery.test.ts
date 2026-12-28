import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CutOff } from "@shared/authFailure";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  type SetupExtras,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type OwnClaude, ownAllowance } from "../accounts/ownAccounts";
import { ClaudeAuthBackend } from "../claude/claudeAuth";
import { claudeAvailableModels } from "../claude/claudeModels";
import type { Forge, ForgeChange, ForgeCheckState } from "../forge";
import { absentKeychain } from "../host";
import { appPathsFor } from "../paths";
import { AccountVault } from "../pi/accountVault";
import { type AllowanceReaderRun, parseAllowanceReading } from "../quota/allowanceReader";
import type { QuotaHttp } from "../quota/http";
import { FIRSTMATE_RECIPIENT } from "../storage/inboxStore";
import { type ChangeDelivery, createChangeDelivery } from "./changeDelivery";

// Reported in issues 991 and 1552: a Fable refusal held the model until the
// reset it named, though Fable's own weekly had room again days before, so an
// idle task on it never heard that its checks had finished.

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);
fakeCrewTimersEachTest();

const ACCOUNT = "acct_claude";
const FABLE = "claude-fable-5-2";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REFUSED = Date.parse("2026-12-20T14:06:00Z");
const RESET = Date.parse("2026-12-27T10:00:00Z");
const REFUSAL: CutOff = { class: "no_headroom", resetsAt: RESET, model: FABLE };
/** A real usage answer with usage credits switched off, as the reports had them. */
const USAGE = JSON.parse(
  readFileSync(join(__dirname, "../../../tests/fixtures/quota-credits/claude-usage.json"), "utf8"),
) as { seven_day: object; limits: { scope: unknown }[] };

type CredentialStep = "opened" | "renewed";

/** One Claude account over the real vault and allowance sensor, as a computer of either kind builds them. */
async function claudeAccount(mayAsk: boolean, claude: Partial<OwnClaude> = {}) {
  const clock = { now: REFUSED };
  const used = { week: 40, fable: 98 };
  let answer: Promise<void> | undefined;
  let asked = 0;
  let runs = 0;
  let credentialWait: { while: CredentialStep; run: () => void } | undefined;
  const reached = (step: CredentialStep) => {
    if (credentialWait?.while !== step) return;
    const { run } = credentialWait;
    credentialWait = undefined;
    run();
  };
  const configDir = scratchDir("model-hold-claude-");
  const signIn = (accessToken: string) =>
    writeFileSync(
      join(configDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken,
          refreshToken: "stand-in-refresh",
          expiresAt: Date.parse("2099-01-01T00:00:00Z"),
          subscriptionType: "max",
        },
      }),
    );
  signIn("stand-in-token");
  const paths = appPathsFor(scratchDir("model-hold-app-"));
  mkdirSync(paths.accountsDir, { recursive: true });
  writeFileSync(
    join(paths.accountsDir, "registry.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: ACCOUNT,
          providerId: "anthropic-claude",
          kind: "subscription_oauth",
          label: "Claude",
          enabled: true,
          createdAt: 1,
        },
      ],
      pins: {},
    }),
  );
  const vault = AccountVault.create(paths, {
    now: () => clock.now,
    backends: [
      new ClaudeAuthBackend({
        available: () => true,
        keychain: absentKeychain,
        configDir: () => configDir,
        run: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        usageRead: async () => {
          signIn("stand-in-renewed-token");
          reached("renewed");
          return undefined;
        },
      }),
    ],
    modelsForAccount: () => claudeAvailableModels(),
  });
  const allowance = ownAllowance(
    {
      vault,
      served: { read: () => undefined, retryDeferred: async () => {} } as never,
      readAccount: async () => {},
    },
    {
      access: async () => {
        reached("opened");
        return undefined;
      },
      configDir: () => configDir,
      keychain: absentKeychain,
      mayAsk,
      ...claude,
      ...(claude.reader
        ? {
            reader: (command: string) => {
              runs += 1;
              return (claude.reader as AllowanceReaderRun)(command);
            },
          }
        : {}),
    },
    () => clock.now,
  );
  const http: QuotaHttp = async () => {
    if (credentialWait?.while === "renewed") return { status: 401, json: {} };
    const resets_at = new Date(RESET).toISOString();
    const reply = {
      status: 200,
      json: {
        ...USAGE,
        seven_day: { ...USAGE.seven_day, utilization: used.week, resets_at },
        limits: USAGE.limits.map((limit) => ({
          ...limit,
          percent: limit.scope ? used.fable : used.week,
          resets_at,
        })),
      },
    };
    asked += 1;
    await answer;
    return reply;
  };
  const sensor = allowance.sensor({ http });
  const read = async () => {
    const { snapshot } = await sensor("demand");
    expect(snapshot.providers.find((row) => row.accountId === ACCOUNT)?.status).toBe("ok");
  };
  await vault.health(ACCOUNT, { refresh: true });
  if (!claude.reader) await read();
  return {
    vault,
    clock,
    used,
    read,
    /** Starts a reading Claude has sampled but not answered, until the returned call lets it land. */
    readSlowly: async () => {
      const before = asked;
      let land = () => {};
      answer = new Promise((resolve) => {
        land = resolve;
      });
      const reading = read();
      await vi.waitFor(() => expect(asked).toBe(before + 1));
      return async () => {
        answer = undefined;
        land();
        await reading;
      };
    },
    /** Runs this once, while the next reading's sign-in is opened, or renewed after Claude rejects it. */
    whileSignInIs: (step: CredentialStep, run: () => void) => {
      credentialWait = { while: step, run };
    },
    asked: () => asked,
    refuse: (refusal: CutOff = REFUSAL) => allowance.noteCutOff(ACCOUNT, refusal, undefined),
    readerRuns: () => runs,
    held: () => vault.modelHolds.held(ACCOUNT, FABLE) !== undefined,
  };
}

describe.each([
  { computer: "the home", mayAsk: true },
  { computer: "a computer that runs work", mayAsk: false },
])("a refused model on $computer", ({ mayAsk }) => {
  it("stays held while its own weekly catches up with the refusal, and is let go once that weekly shows more", async () => {
    const at = await claudeAccount(mayAsk);
    at.refuse();
    at.clock.now += 6 * MINUTE;
    at.used.fable = 99;
    await at.read();
    at.clock.now += 6 * MINUTE;
    at.used.fable = 100;
    await at.read();
    at.clock.now += 2 * DAY;
    at.used.week = 20;
    await at.read();
    expect(at.held()).toBe(true);

    at.clock.now += 6 * MINUTE;
    at.used.fable = 21;
    await at.read();
    expect(at.held()).toBe(false);
  });

  it("stays held when a reading taken before the latest refusal lands after it, and is let go by the next", async () => {
    const at = await claudeAccount(mayAsk);
    at.refuse();
    at.clock.now += 6 * MINUTE;
    at.used.fable = 90;
    const land = await at.readSlowly();
    at.clock.now += MINUTE;
    at.refuse();
    await land();
    expect(at.held()).toBe(true);

    at.clock.now += 6 * MINUTE;
    await at.read();
    expect(at.held()).toBe(false);
  });

  it.each(["opened", "renewed"] as const)(
    "is let go by a request sent after the latest refusal, though its refresh began before, while the sign-in was being %s",
    async (step) => {
      const at = await claudeAccount(mayAsk);
      at.refuse();
      at.clock.now += 6 * MINUTE;
      at.used.fable = 21;
      const refusedMeanwhile = vi.fn(() => {
        at.clock.now += MINUTE;
        at.refuse();
        at.clock.now += MINUTE;
      });
      at.whileSignInIs(step, refusedMeanwhile);
      const asked = at.asked();
      await at.read();
      expect(refusedMeanwhile).toHaveBeenCalledTimes(1);
      expect(at.asked()).toBe(asked + 1);
      expect(at.held()).toBe(false);
    },
  );

  // A hub's reader names Opus's own weekly (docs/quota.md, "An allowance reader").
  it("stays held when its allowance reader started before the latest refusal, and is let go by the next run", async () => {
    const opus = "claude-opus-5-5";
    const refusal = { class: "no_headroom", resetsAt: RESET, model: opus } as const;
    let left = 0;
    let slow: Promise<void> | undefined;
    const at = await claudeAccount(mayAsk, {
      access: async () => ({ source: "claude-settings", digest: "hub" }),
      reader: async () => {
        const reading = parseAllowanceReading(
          JSON.stringify({
            windows: [
              { id: "seven_day", left_percent: 60, resets_at: new Date(RESET).toISOString() },
              { id: "seven_day_opus", left_percent: left },
            ],
          }),
          REFUSED,
        );
        await slow;
        if (!reading) throw new Error("the reading did not parse");
        return { ok: true, ...reading };
      },
    });
    at.vault.setAllowanceReader(ACCOUNT, "read-hub");
    const held = () => at.vault.modelHolds.held(ACCOUNT, opus) !== undefined;
    await at.read();
    at.refuse(refusal);
    expect(held()).toBe(true);

    at.clock.now += 6 * MINUTE;
    left = 10;
    let land = () => {};
    slow = new Promise((resolve) => {
      land = resolve;
    });
    const reading = at.read();
    // The refusal lands once the reader has run and not yet answered.
    await vi.waitFor(() => expect(at.readerRuns()).toBe(2));
    at.clock.now += MINUTE;
    at.refuse(refusal);
    slow = undefined;
    land();
    await reading;
    expect(held()).toBe(true);

    at.clock.now += 6 * MINUTE;
    await at.read();
    expect(held()).toBe(false);
  });
});

/** A direct-pr task on Fable that opened its change, ended its turn and is idle, with its checks running. */
async function idleOnChecks(at: Awaited<ReturnType<typeof claudeAccount>>) {
  const checks: { state: ForgeCheckState } = { state: "pending" };
  const change = (branch: string): ForgeChange => ({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    branch,
    headSha: "cafe0001feedbeef",
  });
  const forge = {
    kind: "github",
    host: "github.com",
    place: "GitHub",
    hasChecks: true,
    defaultBranch: async () => "main",
    changeFor: async (branch: string) => change(branch),
    checks: async () => ({ items: [{ name: "linux-checks", state: checks.state }] }),
    label: () => "#7",
    url: (of: ForgeChange) => of.url,
  } as unknown as Forge;
  const crewmate = fakeCrewmate({ model: { provider: "anthropic-claude", id: FABLE } });
  let delivery: ChangeDelivery | undefined;
  const service = () => {
    if (!delivery) throw new Error("check service not ready");
    return delivery;
  };
  const now = () => at.clock.now;
  const harness = setup(crewmate, {
    now,
    accounts: {
      selectForSpawn: () => ACCOUNT,
      reselectForResume: () => ({ accountId: ACCOUNT, changed: false }),
      labelOf: () => "Claude",
    },
    routedModel: { provider: "anthropic-claude", id: FABLE },
    serveability: {
      cutOff: (accountId) => at.vault.cutOff(accountId),
      modelHeld: (accountId, model) => at.vault.modelHolds.held(accountId, model),
      providerName: () => "Claude",
    },
    openChange: (taskId, input) => service().publication.open(taskId, input),
    checkChange: (taskId, input) => service().checkTool.checkForCrew(taskId, input),
    readCheckWatch: (taskId) => service().checks.readWatched(taskId),
  } satisfies SetupExtras);
  const { supervisor, tasks, repos, inbox } = harness;
  // A hold's end is told from the durable name its beginning was stored under.
  supervisor.setFirstmateHooks({
    notifyOp: (wake, origin, ref) => {
      if (typeof wake !== "string") inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin, ref);
    },
    retryConverse: () => {},
  });
  delivery = createChangeDelivery({ tasks, repos, forgeFor: () => forge, now });
  at.vault.onCutOffChange(() => supervisor.reconcileCutOffs());
  const { repo } = await repos.setup({ kind: "init", name: "watched" });
  repos.configure(repo.id, { delivery: "direct-pr" });
  const { taskId } = await supervisor.intake.commission({
    title: "Ship it",
    intent: intentOf("Ship the fix"),
    repoId: repo.id,
  });
  await tick();
  await harness.specs[0]?.onCheckChange?.();
  crewmate.emit({ type: "turn_end", taskId });
  crewmate.finishPrompt();
  await tick();
  return {
    finishChecks: async () => {
      checks.state = "success";
      at.clock.now += 5 * MINUTE;
      supervisor.watch.reconcileIdle(at.clock.now);
      await supervisor.watch.pollCheckWatches(at.clock.now);
      await supervisor.watch.sweepInbox(at.clock.now);
      await tick();
      expect(tasks.get(taskId)?.delivery?.ci).toBe("green");
    },
    laneHold: () => supervisor.facts.laneHold(taskId),
    settle: tick,
    checkWakes: () =>
      crewmate.promptCalls.filter((text) => text.startsWith("The checks on pull request")).length,
  };
}

describe("an idle task on a refused model, when its checks finish", () => {
  it("is woken at once when the model's own weekly showed room before then", async () => {
    const at = await claudeAccount(true);
    const task = await idleOnChecks(at);
    at.refuse();
    await task.settle();
    expect(task.laneHold()).toEqual({ kind: "account", model: FABLE });
    at.clock.now += 2 * DAY;
    at.used.fable = 21;
    await at.read();
    await task.finishChecks();
    expect(task.checkWakes()).toBe(1);
  });

  it("waits while the model is still spent, and is woken by a turn another task had served on it", async () => {
    const at = await claudeAccount(true);
    const task = await idleOnChecks(at);
    at.used.fable = 100;
    at.clock.now += 6 * MINUTE;
    await at.read();
    at.refuse();
    await task.settle();
    at.clock.now += 2 * DAY;
    await at.read();
    await task.finishChecks();
    expect(task.laneHold()).toEqual({ kind: "account", model: FABLE });
    expect(task.checkWakes()).toBe(0);

    at.vault.noteAccepted(ACCOUNT, { model: FABLE, startedAt: at.clock.now });
    await task.settle();
    expect(task.checkWakes()).toBe(1);
  });

  it("wakes the task on a real reset even after an earlier false release consumed provider-back", async () => {
    const at = await claudeAccount(true);
    const task = await idleOnChecks(at);
    at.used.fable = 100;
    at.clock.now += 6 * MINUTE;
    await at.read();
    at.refuse();
    await task.settle();
    expect(task.laneHold()).toEqual({ kind: "account", model: FABLE });

    // Small rise releases early and consumes AccountHolds' provider-back for the first outage.
    at.clock.now += 5 * MINUTE;
    at.used.fable = 99;
    await at.read();
    await task.settle();
    expect(task.laneHold()).toBeUndefined();

    // Provider still refuses before the old reset; checks finish while re-held.
    at.clock.now += MINUTE;
    at.refuse();
    await task.settle();
    await task.finishChecks();
    expect(task.laneHold()).toEqual({ kind: "account", model: FABLE });
    expect(task.checkWakes()).toBe(0);

    // Another small rise stays held instead of flapping.
    at.clock.now += 5 * MINUTE;
    at.used.fable = 95;
    await at.read();
    await task.settle();
    expect(task.laneHold()).toEqual({ kind: "account", model: FABLE });
    expect(task.checkWakes()).toBe(0);

    // A real early reset ends the hold and AccountHolds delivers the kept wake.
    at.clock.now += 5 * MINUTE;
    at.used.fable = 21;
    await at.read();
    await task.settle();
    expect(task.laneHold()).toBeUndefined();
    expect(task.checkWakes()).toBe(1);
  });
});
