import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import type { CutOff } from "@shared/authFailure";
import { runAntigravityMultiAccount } from "@shared/providers";
import type { QuotaSnapshotView } from "@shared/quota";
import type { WorkShape } from "@shared/routingPolicy";
import { describe, expect, it } from "vitest";
import type { AgyCommandScenario } from "../../../tests/helpers/agyCommandStandIn";
import type { AgyScenario } from "../../../tests/helpers/agyStandIn";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { freshDatabase as openInMemoryDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AccountBackend, statusFromHealth } from "../accounts/accountBackend";
import { appPathsFor } from "../paths";
import { AccountVault } from "../pi/accountVault";
import { pushedProviderViews } from "../quota/pushedQuota";
import type { QuotaService } from "../quota/quotaService";
import { recordCutOff } from "../quota/spentAllowance";
import { AccountSelector } from "../routing/accountRouter";
import { Router } from "../routing/router";
import { SessionBinder } from "../session/binding";
import type { ModelSession, SessionEvent } from "../session/session";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { AntigravityHome } from "./antigravityHome";
import { antigravityAvailableModels } from "./antigravityModels";
import { ANTIGRAVITY_ACCOUNT_SWITCHED, ANTIGRAVITY_WORDS } from "./antigravitySession";
import type { UsageRead } from "./antigravityUsage";
import { parseUsageGroups, parseUsageReport } from "./usageReport";

/**
 * Intent: INF-7957's approved plan restores Antigravity crewmates "so saved
 * accounts come back", and its review asked that a restored account take
 * routed work and that a sign-in the program refuses on reopening a
 * conversation withhold the account from routing and allowance reads.
 * INF-8117: a new account's first turn runs on the model it offers before
 * any session has named the program's list. The vault, router, account
 * selector, binder and the host's Antigravity wiring are the app's own; the
 * program is the scripted stand-in (`tests/helpers/agyStandIn.ts`), and the
 * account's sign-in check answers healthy, as the installed program would.
 */

const STAND_IN = join(import.meta.dirname, "../../../tests/helpers/agyStandIn.ts");
const SAVED_ID = "acct_agy_saved";
const UNCLEAR: WorkShape = { kind: "unclear", kind_source: "none" };

/**
 * The installed program's own answer to `session/new` on a Google AI plan,
 * read from `agy acp`, its conversation id replaced and its plan tier left out.
 */
const PROGRAM_ANSWER = JSON.parse(
  readFileSync("tests/fixtures/antigravity/session-new.json", "utf8"),
) as {
  configOptions: {
    category: string;
    currentValue: string;
    options: { value: string; name: string }[];
  }[];
};

function programChoice(category: "model" | "thought_level") {
  const choice = PROGRAM_ANSWER.configOptions.find((option) => option.category === category);
  if (!choice) throw new Error(`The program's answer offers no ${category} choice`);
  return choice;
}

function accountVault() {
  const paths = appPathsFor(scratchDir("infinitary-vault-"));
  mkdirSync(paths.accountsDir, { recursive: true });
  // The entry a sign-in writes, which is also how an account saved before Antigravity was removed reads.
  writeFileSync(
    join(paths.accountsDir, "registry.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: SAVED_ID,
          providerId: ANTIGRAVITY_PROVIDER_ID,
          kind: "subscription_oauth",
          label: "Personal",
          enabled: true,
          createdAt: 3,
        },
      ],
      pins: {},
    }),
  );
  const backend: AccountBackend = {
    id: "antigravity",
    authTypes: () => ["oauth"],
    login: async () => {},
    logout: async () => ({ login: "kept" }),
    health: async () => ({ state: "healthy", authType: "oauth" }),
    renew: async () => ({ outcome: "unsupported" }),
    status: async () => statusFromHealth({ state: "healthy", authType: "oauth" }),
    binding: () => ({ via: "antigravity-login" }),
  };
  return AccountVault.create(paths, {
    backends: [backend],
    // The shipped list, which serves until an account's own read succeeds
    // (`createAccountStore`).
    modelsForAccount: ({ providerId }) =>
      providerId === ANTIGRAVITY_PROVIDER_ID ? antigravityAvailableModels() : [],
  });
}

/**
 * The app's routing over the vault's accounts: the router and account
 * selector, walking the quota service's catalog of the shipped Antigravity
 * rows with allowance to spare.
 */
function routing(vault: AccountVault) {
  const db = openInMemoryDatabase();
  const quota = {
    latest: () => undefined,
    latestModels: () => ({
      generatedAt: "now",
      models: antigravityAvailableModels().map((model) => ({
        provider: "antigravity",
        id: model.id,
        label: model.name,
        effectivePercentRemaining: 90,
      })),
    }),
    refresh: async () => undefined,
  } as unknown as QuotaService;
  const availableModels = () => vault.availableModelsByAccount().flatMap((row) => row.models);
  const router = new Router({
    decisions: new DecisionStore(db),
    settings: new SettingsStore(db),
    quota,
    availableModels,
  });
  const selector = new AccountSelector({
    pool: vault,
    quota,
    flagshipAccountId: () => null,
    decisions: new DecisionStore(db),
    accountModels: () => vault.availableModelsByAccount(),
  });
  return { quota, router, selector, placed: { work: [], samples: [], charges: {} } };
}

function program(scenario: AgyScenario) {
  const dir = scratchDir("infinitary-antigravity-home-");
  const scenarioPath = join(dir, "scenario.json");
  const logPath = join(dir, "agy-log.jsonl");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const person = join(dir, "person");
  mkdirSync(person);
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const log = () =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    launch: () => ({ command: process.execPath, args: [STAND_IN, scenarioPath, logPath] }),
    person,
    cwd,
    recordDir: join(dir, "record"),
    log,
  };
}

describe("a restored Antigravity account on this computer", () => {
  it("takes routed crewmate work, and a sign-in refused on reopening withholds it from routing and allowance reads", async () => {
    const vault = accountVault();
    await vault.status(SAVED_ID);
    const { quota, router, selector, placed } = routing(vault);

    const choice = router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice;
    expect(choice?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(choice?.id).toMatch(/^gemini-/);
    const accountId = selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed);
    expect(accountId).toBe(SAVED_ID);
    const binding = await new SessionBinder({
      runtimeFor: () => Promise.reject(new Error("no Pi runtime here")),
    }).bindAccount(SAVED_ID, ANTIGRAVITY_PROVIDER_ID);
    expect(binding).toEqual({ backend: "antigravity", accountId: SAVED_ID });

    // The conversation the task ran is reopened, and the program's sign-in is gone.
    const agy = program({ resume: true, authAt: "session/resume", turns: [] });
    const reads: string[] = [];
    const home = new AntigravityHome({
      launch: agy.launch,
      home: agy.person,
      readUsage: async (): Promise<UsageRead> => {
        reads.push("read");
        return { status: "unreadable", detail: "not read here" };
      },
    });
    home.connect(
      vault,
      { replace: () => {} },
      quota,
      (id, cutOff) =>
        recordCutOff(
          {
            providerOf: (accountId) => vault.get(accountId)?.providerId,
            latest: () => undefined,
            sensedLeft: () => undefined,
            hold: (accountId, held, seen) => vault.noteCutOff(accountId, held, seen),
            holding: (accountId) => vault.cutOff(accountId)?.class === "no_headroom",
            refuse: () => {},
            refresh: () => {},
          },
          id,
          cutOff,
          Date.now(),
        ),
      { served: { refresh: async () => undefined }, accountsDir: scratchDir("infinitary-vault-") },
    );
    const spec = codingSpec({
      binding,
      cwd: agy.cwd,
      instructions: "You are a crewmate on the print shop project.",
      tools: [],
      recordDir: agy.recordDir,
    });
    const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
    const resumed = {
      ...spec,
      shape:
        spec.shape.turns === "rolling"
          ? {
              ...spec.shape,
              record: {
                ...spec.shape.record,
                resume: { backend: "antigravity" as const, sessionId: "standin-earlier" },
              },
            }
          : spec.shape,
    };
    await expect(factory.open(resumed)).rejects.toThrow(ANTIGRAVITY_WORDS.signedOut);
    expect(agy.log()).toContainEqual(expect.objectContaining({ method: "session/resume" }));

    expect(vault.cutOff(SAVED_ID)?.class).toBe("signed_out");
    expect(router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice).toBeUndefined();
    expect(selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed)).toBeUndefined();
    expect(await home.press()).toBe(false);
    expect(reads).toEqual([]);
  });
});

describe("a new Antigravity account on this computer", () => {
  it("is routed, before any session, only a model the program offers, and its first turn runs on it", async () => {
    // INF-8117: the shipped list named gemini-3.8-flash after the program
    // stopped offering it, so a new account's first turn was refused with
    // "Antigravity does not offer the model gemini-3.8-flash on this sign-in".
    const offered = programChoice("model");
    const offeredIds = offered.options.map((option) => option.value);
    for (const model of antigravityAvailableModels()) expect(offeredIds).toContain(model.id);

    const vault = accountVault();
    await vault.status(SAVED_ID);
    const { router, selector, placed } = routing(vault);
    const choice = router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice;
    expect(choice?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(offeredIds).toContain(choice?.id);
    expect(selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed)).toBe(SAVED_ID);
    const binding = await new SessionBinder({
      runtimeFor: () => Promise.reject(new Error("no Pi runtime here")),
    }).bindAccount(SAVED_ID, ANTIGRAVITY_PROVIDER_ID);

    const agy = program({
      models: offered.options.map((option) => ({ id: option.value, name: option.name })),
      currentModel: offered.currentValue,
      thoughtLevels: programChoice("thought_level").options.map((option) => option.value),
      turns: [[{ say: "Tidied the notes." }]],
    });
    const home = new AntigravityHome({ launch: agy.launch, home: agy.person });
    const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
    const session = await factory.open(
      codingSpec({
        binding,
        cwd: agy.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: choice?.id ?? "" },
        recordDir: agy.recordDir,
      }),
    );
    const events: SessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.prompt("Tidy the notes.");
    } finally {
      session.dispose();
      await session.closed();
    }

    expect(events).toContainEqual({
      type: "model_served",
      model: { provider: ANTIGRAVITY_PROVIDER_ID, id: choice?.id },
    });
    expect(events.map((event) => event.type)).not.toContain("turn_failed");
    expect(events.at(-1)).toEqual({ type: "turn_closed", text: "Tidied the notes." });
  });
});

/**
 * Intent: INF-14321 - an Antigravity account that reaches a plan limit,
 * five-hour or weekly, gets no crewmate turns on the spent limit's models
 * until it resets, though the program never sends the protocol's refusal
 * stop, and nothing is held on ordinary words that only look like a limit.
 * INF-14575 (#982) narrows the hold to the spent limit's own model group:
 * the Gemini group's models are held while the Claude and GPT group keeps
 * serving, and the other way round. The program's two real forms are
 * INF-11837's read of agy 1.5.25 and 1.5.26: a failed step's message chunk
 * then `end_turn`, or a -32603 prompt error. The usage report is the
 * program's real capture (`tests/fixtures/antigravity/usage-report.json`)
 * with its resets moved ahead of today and, for a paid plan, the five-hour
 * limit Google's /usage page documents, named as the program's report
 * names it (`5h`).
 */
describe("an Antigravity account that reaches a plan limit", () => {
  const HOUR = 3_600_000;
  const GEMINI = "Gemini Models";
  const CLAUDE = "Claude and GPT models";

  type Left = { weekly: number; fiveHour?: number };
  type Resets = { weekly: number; fiveHour?: number };

  /**
   * The program's usage report as `agy -p /usage` prints it, with the Gemini
   * group's limits given and, when named, the Claude and GPT group's.
   */
  function usageReport(left: Left, resets: Resets, other?: { left: Left; resets: Resets }) {
    const report = JSON.parse(readFileSync("tests/fixtures/antigravity/usage-report.json", "utf8"));
    const [gemini, claude] = report.command.data.groups;
    setLimits(gemini, "gemini", left, resets);
    if (other) setLimits(claude, "3p", other.left, other.resets);
    else claude.buckets[0].reset_time = printed(ahead(120 * HOUR));
    return JSON.stringify(report);
  }

  function setLimits(
    group: { buckets: Record<string, unknown>[] },
    id: string,
    left: Left,
    resets: Resets,
  ) {
    const [weekly] = group.buckets;
    if (!weekly) throw new Error("The captured report's group has no weekly limit");
    weekly.remaining_fraction = left.weekly;
    weekly.reset_time = printed(resets.weekly);
    if (left.fiveHour !== undefined) {
      group.buckets.push({
        id: `${id}-5h`,
        name: "Five Hour Limit Remaining",
        window: "5h",
        remaining_fraction: left.fiveHour,
        reset_time: printed(resets.fiveHour ?? 0),
      });
    }
  }

  /** The usage read's answer to a printed report, as `readUsageReport` reads it. */
  function readOf(stdout: string): UsageRead {
    const windows = parseUsageReport(stdout, Date.now());
    const groups = parseUsageGroups(stdout);
    if (!windows) return { status: "unreadable", detail: "no plan windows" };
    return { status: "ok", windows, ...(groups ? { groups } : {}) };
  }

  /** A time the report names, in whole seconds as the program prints them. */
  const ahead = (ms: number) => Math.floor(Date.now() / 1000) * 1000 + ms;
  const printed = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");

  /** A Claude model the program offers on a paid plan beside its Gemini rows (#982). */
  const CLAUDE_SONNET = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" };
  /** A second Gemini model, which shares the Gemini group's limits. */
  const GEMINI_NEON = { id: "gemini-4-neon", name: "Gemini 4 Neon" };

  /**
   * An account whose crewmate opens a session on the routed Gemini model, or
   * on `opens` when given, with the program offering its captured Gemini row
   * and a Claude row.
   */
  async function limitWorld(
    scenario: AgyScenario,
    first: string,
    opens?: { id: string; name: string },
    latest?: QuotaSnapshotView,
  ) {
    const vault = accountVault();
    await vault.status(SAVED_ID);
    const { quota, selector, placed, router } = routing(vault);
    const model =
      opens?.id ?? router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice?.id ?? "";
    const offered = programChoice("model");
    const agy = program({
      models: [
        ...offered.options.map((option) => ({ id: option.value, name: option.name })),
        GEMINI_NEON,
        CLAUDE_SONNET,
        ...(opens && opens !== CLAUDE_SONNET && opens !== GEMINI_NEON ? [opens] : []),
      ],
      currentModel: offered.currentValue,
      ...scenario,
    });
    let report = first;
    let reads = 0;
    const home = new AntigravityHome({
      launch: agy.launch,
      home: agy.person,
      readUsage: async () => {
        reads += 1;
        return readOf(report);
      },
    });
    const hold = (id: string, cutOff: CutOff) =>
      recordCutOff(
        {
          providerOf: (accountId) => vault.get(accountId)?.providerId,
          latest: () => latest,
          // Antigravity's plan windows arrive through the pushed quota snapshot, not a sensor.
          sensedLeft: () => undefined,
          hold: (accountId, held, seen) => vault.noteCutOff(accountId, held, seen),
          holding: (accountId) => vault.cutOff(accountId)?.class === "no_headroom",
          refuse: () => {},
          refresh: () => {},
        },
        id,
        cutOff,
        Date.now(),
      );
    home.connect(vault, { replace: () => {} }, quota, hold, {
      served: { refresh: async () => undefined },
      accountsDir: scratchDir("infinitary-vault-"),
    });
    const session = await home.sessions("9.9.9-test", { refresh: async () => undefined }).open(
      codingSpec({
        binding: { backend: "antigravity", accountId: SAVED_ID },
        cwd: agy.cwd,
        recordDir: agy.recordDir,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: model },
      }),
    );
    const events: SessionEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
      // The host records a failed turn's cut-off on its account (`crewToolHooks`).
      if (event.type === "turn_failed" && event.cutOff) hold(SAVED_ID, event.cutOff);
    });
    return {
      vault,
      home,
      session,
      events,
      reads: () => reads,
      prints: (next: string) => {
        report = next;
      },
      model,
      // Whether the account serves crewmate work now (`AccountSelector.serving`).
      serves: () => selector.serving(SAVED_ID),
      // The hold standing on one of the account's models (`ModelHoldBook.held`).
      held: (id: string) => vault.modelHolds.held(SAVED_ID, id),
      prompt: async (...texts: string[]) => {
        try {
          for (const text of texts) await session.prompt(text);
        } finally {
          session.dispose();
          await session.closed();
        }
      },
    };
  }

  it("holds the Gemini models until the five-hour limit's reset when the program ends the turn on its failed step, and Claude keeps serving", async () => {
    const resets = { weekly: ahead(100 * HOUR), fiveHour: ahead(2 * HOUR) };
    const world = await limitWorld(
      {
        turns: [[{ say: "Reading the notes first." }, { errorStep: "5-hour usage limit reached" }]],
      },
      usageReport({ weekly: 0.978, fiveHour: 0 }, resets),
    );
    expect(world.model).toBe("gemini-4-hydrogen");
    expect(world.serves()).toBe(true);
    await world.prompt("Tidy the notes.");

    expect(world.events).toContainEqual({
      type: "turn_failed",
      taskId: expect.any(String),
      error: ANTIGRAVITY_WORDS.spent,
      cutOff: {
        class: "no_headroom",
        resetsAt: resets.fiveHour,
        spent: ["gemini-5h"],
        model: "gemini-4-hydrogen",
        limit: GEMINI,
      },
    });
    // The notice is no finished turn's closing words, so it is never taken as a result.
    expect(world.events.at(-1)).toEqual({ type: "turn_closed" });
    expect(world.held("gemini-4-hydrogen")).toMatchObject({
      resetsAt: resets.fiveHour,
      limit: GEMINI,
    });
    // The group's other model shares the spent limit.
    expect(world.held(GEMINI_NEON.id)).toMatchObject({ resetsAt: resets.fiveHour, limit: GEMINI });
    // The other group's model and the account itself stay free.
    expect(world.held(CLAUDE_SONNET.id)).toBeUndefined();
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
    expect(world.serves()).toBe(true);

    // A reading with the five-hour limit still spent keeps the hold, though the weekly has room.
    await world.home.press();
    expect(world.held("gemini-4-hydrogen")).toMatchObject({ limit: GEMINI });
    // The reading that shows it back ends the hold before its reset.
    world.prints(usageReport({ weekly: 0.978, fiveHour: 1 }, resets));
    await world.home.press();
    expect(world.held("gemini-4-hydrogen")).toBeUndefined();
    expect(world.held(GEMINI_NEON.id)).toBeUndefined();
  });

  // Intent: a hold ends early only when a report names the spent limit and
  // shows room in it (docs/quota.md).
  it("keeps the hold through a report that names only the weekly limit, for a group's models and for the account", async () => {
    const resets = { weekly: ahead(100 * HOUR), fiveHour: ahead(2 * HOUR) };
    const spent = usageReport({ weekly: 0.978, fiveHour: 0 }, resets);
    const turns: AgyScenario["turns"] = [[{ errorStep: "5-hour usage limit reached" }]];
    const group = await limitWorld({ turns }, spent);
    await group.prompt("Tidy the notes.");
    const account = await limitWorld({ turns }, spent, { id: "kimi-k3", name: "Kimi K3" });
    await account.prompt("Tidy the notes.");

    for (const world of [group, account]) {
      world.prints(usageReport({ weekly: 0.978 }, resets));
      await world.home.press();
    }

    expect(group.held("gemini-4-hydrogen")).toMatchObject({ resetsAt: resets.fiveHour });
    expect(group.held(GEMINI_NEON.id)).toMatchObject({ resetsAt: resets.fiveHour });
    expect(account.vault.cutOff(SAVED_ID)).toMatchObject({ resetsAt: resets.fiveHour });

    for (const world of [group, account]) {
      world.prints(usageReport({ weekly: 0.978, fiveHour: 1 }, resets));
      await world.home.press();
    }
    expect(group.held("gemini-4-hydrogen")).toBeUndefined();
    expect(account.vault.cutOff(SAVED_ID)).toBeUndefined();
  });

  // INA-104: a protocol refusal with no named limits still recovers on a higher allowance reading.
  it("releases an inferred account hold on recheck only once allowance rises", async () => {
    const now = Date.now();
    const resets = { weekly: ahead(100 * HOUR) };
    const first = usageReport({ weekly: 0.8 }, resets, { left: { weekly: 1 }, resets });
    const reading = readOf(first);
    if (reading.status !== "ok") throw new Error("The usage report has no plan windows");
    const latest: QuotaSnapshotView = {
      generatedAt: new Date(now).toISOString(),
      fetchedAt: now,
      providers: pushedProviderViews(
        [
          {
            accountId: SAVED_ID,
            accountLabel: "Personal",
            quotaId: "antigravity",
            providerLabel: "Antigravity",
          },
        ],
        () => reading.windows,
        now,
      ),
    };
    const world = await limitWorld({ turns: [[{ stop: "refusal" }]] }, first, undefined, latest);
    await world.prompt("Tidy the notes.");
    expect(world.vault.cutOff(SAVED_ID)).toMatchObject({
      class: "no_headroom",
      leftPercent: 80,
      resetsAt: resets.weekly,
    });
    expect(world.vault.cutOff(SAVED_ID)?.spent).toBeUndefined();

    await world.home.press();
    expect(world.serves()).toBe(false);

    world.prints(usageReport({ weekly: 1 }, resets, { left: { weekly: 1 }, resets }));
    await world.home.press();
    expect(world.serves()).toBe(true);
  });

  it("holds the Gemini models until the weekly reset when the program answers the prompt with its error", async () => {
    const weekly = ahead(100 * HOUR);
    const world = await limitWorld(
      { turns: [[{ promptError: "weekly usage limit reached" }]] },
      usageReport({ weekly: 0 }, { weekly }),
    );
    await world.prompt("Tidy the notes.");

    expect(world.events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        cutOff: {
          class: "no_headroom",
          resetsAt: weekly,
          spent: ["gemini-weekly"],
          model: world.model,
          limit: GEMINI,
        },
      }),
    );
    expect(world.held(world.model)).toMatchObject({ resetsAt: weekly, limit: GEMINI });
    expect(world.held(CLAUDE_SONNET.id)).toBeUndefined();
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
  });

  it("holds the Claude model on the Claude and GPT group's spent limit, and the Gemini models keep serving", async () => {
    const weekly = ahead(30 * HOUR);
    const world = await limitWorld(
      { turns: [[{ promptError: "weekly usage limit reached" }]] },
      usageReport(
        { weekly: 0.978 },
        { weekly: ahead(100 * HOUR) },
        { left: { weekly: 0 }, resets: { weekly } },
      ),
      CLAUDE_SONNET,
    );
    await world.prompt("Tidy the notes.");

    expect(world.events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        cutOff: {
          class: "no_headroom",
          resetsAt: weekly,
          spent: ["3p-weekly"],
          model: CLAUDE_SONNET.id,
          limit: CLAUDE,
        },
      }),
    );
    expect(world.held(CLAUDE_SONNET.id)).toMatchObject({ resetsAt: weekly, limit: CLAUDE });
    expect(world.held("gemini-4-hydrogen")).toBeUndefined();
    expect(world.held(GEMINI_NEON.id)).toBeUndefined();
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
    expect(world.serves()).toBe(true);
  });

  it("holds nothing when a Gemini model's turn fails while only the Claude and GPT group is spent", async () => {
    const world = await limitWorld(
      { turns: [[{ promptError: "weekly usage limit reached" }]] },
      usageReport(
        { weekly: 0.978 },
        { weekly: ahead(100 * HOUR) },
        { left: { weekly: 0 }, resets: { weekly: ahead(30 * HOUR) } },
      ),
    );
    await world.prompt("Tidy the notes.");

    expect(world.events.some((event) => event.type === "turn_failed" && event.cutOff)).toBe(false);
    expect(world.held(world.model)).toBeUndefined();
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
  });

  // INF-11388 review: a model no usage group names has no group of its own to
  // be held on, so a spent limit holds the whole account until its reset.
  it("holds the whole account when a model no group names ends its turn on a spent limit", async () => {
    const weekly = ahead(30 * HOUR);
    const world = await limitWorld(
      { turns: [[{ promptError: "weekly usage limit reached" }]] },
      usageReport(
        { weekly: 0.978 },
        { weekly: ahead(100 * HOUR) },
        { left: { weekly: 0 }, resets: { weekly } },
      ),
      { id: "kimi-k3", name: "Kimi K3" },
    );
    await world.prompt("Tidy the notes.");

    expect(world.events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        cutOff: { class: "no_headroom", resetsAt: weekly, spent: ["3p-weekly"] },
      }),
    );
    expect(world.vault.cutOff(SAVED_ID)).toMatchObject({ class: "no_headroom", resetsAt: weekly });
    expect(world.held("kimi-k3")).toBeUndefined();
    expect(world.serves()).toBe(false);
  });

  it("holds nothing on the model's own words, even while the report shows the limit spent", async () => {
    const world = await limitWorld(
      { turns: [[{ say: "The notes say:\n\u26a0 5-hour usage limit reached." }]] },
      usageReport(
        { weekly: 0.978, fiveHour: 0 },
        { weekly: ahead(100 * HOUR), fiveHour: ahead(2 * HOUR) },
      ),
    );
    await world.prompt("Quote the notes.");

    expect(world.events.map((event) => event.type)).not.toContain("turn_failed");
    expect(world.events.at(-1)).toEqual({
      type: "turn_closed",
      text: "The notes say:\n\u26a0 5-hour usage limit reached.",
    });
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
  });

  it("holds nothing when the program's failed step or error meets a report with room", async () => {
    const world = await limitWorld(
      {
        turns: [
          [{ errorStep: "5-hour usage limit reached" }],
          [{ promptError: "weekly usage limit reached" }],
        ],
      },
      usageReport(
        { weekly: 0.978, fiveHour: 0.4 },
        { weekly: ahead(100 * HOUR), fiveHour: ahead(2 * HOUR) },
      ),
    );
    const before = world.reads();
    await world.prompt("Go on.", "Go on.");

    // Each failed form asked the report once.
    expect(world.reads() - before).toBeGreaterThanOrEqual(2);
    expect(world.events.filter((event) => event.type === "turn_failed")).toEqual([
      expect.objectContaining({ error: "weekly usage limit reached" }),
    ]);
    expect(world.events.some((event) => event.type === "turn_failed" && event.cutOff)).toBe(false);
    expect(world.vault.cutOff(SAVED_ID)).toBeUndefined();
    expect(world.serves()).toBe(true);
  });

  /**
   * Intent: when the Google account signed in to Antigravity on a computer
   * changes, every task there runs its next turn on the new account in a
   * fresh conversation instead of failing with the old account's "Individual
   * quota reached", no running turn is cut, and an unchanged account never
   * gets a new conversation (including when an unused quota group's rolling
   * reset_time advances with the clock).
   */
  describe("when the signed-in Google account changes on the computer", () => {
    const COMMAND_STAND_IN = join(
      import.meta.dirname,
      "../../../tests/helpers/agyCommandStandIn.ts",
    );

    /**
     * Usage report where an unused group (`weekly === 1`) rolls its reset time
     * forward as `clock + 168h` just like real `agy -p /usage` output.
     */
    function clockedUsageReport(
      clock: number,
      gemini: { left: number; resetAt?: number },
      claude: { left: number; resetAt?: number } = { left: 1 },
    ) {
      return usageReport(
        { weekly: gemini.left },
        { weekly: gemini.resetAt ?? clock + 168 * HOUR },
        {
          left: { weekly: claude.left },
          resets: { weekly: claude.resetAt ?? clock + 168 * HOUR },
        },
      );
    }

    async function switchWorld(options: {
      scenario: () => AgyScenario;
      firstReport: string;
      now?: () => number;
      commandScenario?: () => AgyCommandScenario;
    }) {
      const root = scratchDir("infinitary-agy-switch-");
      const cwd = join(root, "project");
      const person = join(root, "person");
      const accountsDir = join(root, "vault");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(person, { recursive: true });
      mkdirSync(accountsDir, { recursive: true });

      const now = options.now ?? Date.now;
      let report = options.firstReport;
      let launchCount = 0;
      let commandCount = 0;
      const logPaths: string[] = [];
      const open: ModelSession[] = [];

      const vault = accountVault();
      await vault.status(SAVED_ID);
      const { quota } = routing(vault);
      const home = new AntigravityHome({
        home: person,
        now,
        launch: () => {
          launchCount += 1;
          const scenarioPath = join(root, `scenario-${launchCount}.json`);
          const logPath = join(root, `log-${launchCount}.jsonl`);
          writeFileSync(scenarioPath, JSON.stringify(options.scenario()));
          logPaths.push(logPath);
          return { command: process.execPath, args: [STAND_IN, scenarioPath, logPath] };
        },
        ...(options.commandScenario
          ? {
              program: () => {
                commandCount += 1;
                const cmdScenarioPath = join(root, `cmd-${commandCount}.json`);
                const cmdLogPath = join(root, `cmd-${commandCount}.jsonl`);
                writeFileSync(cmdScenarioPath, JSON.stringify(options.commandScenario?.()));
                return {
                  command: process.execPath,
                  args: [COMMAND_STAND_IN, cmdScenarioPath, cmdLogPath],
                };
              },
            }
          : {}),
        readUsage: async () => readOf(report),
      });
      home.connect(vault, { replace: () => {} }, quota, () => {}, {
        served: { refresh: async () => undefined },
        accountsDir,
      });
      const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
      const offered = programChoice("model");
      const modelId = offered.currentValue;

      async function openTask(name: string, resumeId?: string) {
        const recordDir = join(root, `record-${name}`);
        mkdirSync(recordDir, { recursive: true });
        const session = await factory.open(
          codingSpec({
            owner: `task-${name}`,
            binding: { backend: "antigravity", accountId: SAVED_ID },
            cwd,
            recordDir,
            model: { provider: ANTIGRAVITY_PROVIDER_ID, id: modelId },
            ...(resumeId ? { resume: { backend: "antigravity", sessionId: resumeId } } : {}),
          }),
        );
        open.push(session);
        const events: SessionEvent[] = [];
        session.subscribe((event) => events.push(event));
        return { session, events, recordDir };
      }

      function readLog(index: number): Record<string, unknown>[] {
        const path = logPaths[index];
        if (!path) return [];
        try {
          return readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        } catch {
          return [];
        }
      }

      return {
        home,
        vault,
        accountsDir,
        openTask,
        setReport: (next: string) => {
          report = next;
        },
        launches: () => launchCount,
        readLog,
        closeAll: async () => {
          for (const session of open.splice(0)) {
            session.dispose();
            await session.closed();
          }
        },
      };
    }

    const offeredModels = () =>
      programChoice("model").options.map((option) => ({ id: option.value, name: option.name }));

    it("signals restart and clears standing holds after an allowance read sees a different account", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      const resetA = clock + 48 * HOUR;
      const resetB = clock + 120 * HOUR;
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.1, resetAt: resetA }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [[{ say: "Account A turn 1." }], [{ errorStep: "Individual quota reached" }]],
        }),
      });
      try {
        const task = await world.openTask("one");
        await world.home.press();
        await task.session.prompt("First turn on A.");
        expect(task.session.needsAccountRestart?.()).toBe(false);

        // Put a standing hold from Account A on Gemini.
        world.vault.modelHolds.hold(SAVED_ID, "gemini-4-hydrogen", {
          resetsAt: resetA,
          limit: GEMINI,
        });
        expect(world.vault.modelHolds.held(SAVED_ID, "gemini-4-hydrogen")).toBeDefined();

        // Account changes from A to B; B has 90% left and a different weekly reset.
        clock += 10 * 60_000;
        world.setReport(clockedUsageReport(clock, { left: 0.9, resetAt: resetB }));
        await world.home.press();

        expect(task.session.needsAccountRestart?.()).toBe(true);
        expect(world.vault.modelHolds.held(SAVED_ID, "gemini-4-hydrogen")).toBeUndefined();

        // A prompt on the stale session fails immediately with the internal switch sentinel
        // without sending the prompt to the old agy acp process.
        await task.session.prompt("Second turn after switch.");
        expect(task.events).toContainEqual({
          type: "turn_failed",
          taskId: "task-one",
          error: ANTIGRAVITY_ACCOUNT_SWITCHED,
        });
        expect(world.readLog(0).filter((entry) => entry.method === "session/prompt")).toHaveLength(
          1,
        );
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });

    it("detects an account switch during spentUntil after a -32603 quota error or failed error step before any poll", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      const resetA = clock + 48 * HOUR;
      const resetB = clock + 130 * HOUR;
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.1, resetAt: resetA }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [[{ say: "Turn 1 on A." }], [{ promptError: "Individual quota reached" }]],
        }),
      });
      try {
        const task1 = await world.openTask("first");
        const task2 = await world.openTask("second");
        await world.home.press();
        await task1.session.prompt("Start 1.");
        await task2.session.prompt("Start 2.");

        // Switch to B without calling home.press() first.
        clock += 2 * 60_000;
        world.setReport(clockedUsageReport(clock, { left: 0.88, resetAt: resetB }));

        await task1.session.prompt("Next turn on 1.");
        expect(task1.session.needsAccountRestart?.()).toBe(true);
        expect(task1.events).toContainEqual({
          type: "turn_failed",
          taskId: "task-first",
          error: ANTIGRAVITY_ACCOUNT_SWITCHED,
        });
        // Idle task 2 immediately sees the bumped epoch before sending any prompt.
        expect(task2.session.needsAccountRestart?.()).toBe(true);
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });

    it("detects an account switch during spentUntil when the old account ends a turn on a failed error step", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      const resetA = clock + 48 * HOUR;
      const resetB = clock + 130 * HOUR;
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.1, resetAt: resetA }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [[{ say: "Turn 1 on A." }], [{ errorStep: "Individual quota reached" }]],
        }),
      });
      try {
        const task = await world.openTask("error-step");
        await world.home.press();
        await task.session.prompt("Start.");

        clock += 2 * 60_000;
        world.setReport(clockedUsageReport(clock, { left: 0.9, resetAt: resetB }));

        await task.session.prompt("Next turn.");
        expect(task.session.needsAccountRestart?.()).toBe(true);
        expect(task.events).toContainEqual({
          type: "turn_failed",
          taskId: "task-error-step",
          error: ANTIGRAVITY_ACCOUNT_SWITCHED,
        });
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });

    it("skips session/resume when reopening a conversation whose header predates switchedAt, even if a running turn closed after switchedAt", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      const resetA = clock + 48 * HOUR;
      const resetB = clock + 120 * HOUR;
      let account: "A" | "B" = "A";
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.1, resetAt: resetA }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [[{ say: account === "A" ? "Finished after switch." : "Fresh on B." }]],
        }),
      });
      try {
        const first = await world.openTask("reopen");
        const oldId = first.session.sessionId;
        await world.home.press();

        // Advance clock past opening time, switch account while turn runs, then let turn finish
        // so the transcript file's mtimeMs is AFTER switchedAt while its header timestamp is BEFORE.
        clock += 60_000;
        const running = first.session.prompt("Running turn.");
        account = "B";
        world.setReport(clockedUsageReport(clock, { left: 0.95, resetAt: resetB }));
        await world.home.press();
        clock += 5_000;
        await running;

        // Running turn was not cut.
        expect(first.events.filter((event) => event.type === "turn_failed")).toEqual([]);
        expect(first.events.at(-1)).toEqual({
          type: "turn_closed",
          text: "Finished after switch.",
        });
        first.session.dispose();
        await first.session.closed();

        // Reopening from disk checks the session header timestamp (before switchedAt), not mtimeMs.
        const reopened = await world.openTask("reopen", oldId);
        expect(reopened.session.sessionId).not.toBe(oldId);
        expect(world.readLog(1).some((entry) => entry.method === "session/resume")).toBe(false);
        expect(world.readLog(1).some((entry) => entry.method === "session/new")).toBe(true);
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });

    it("keeps the existing conversation when the account is unchanged, even as an unused group's reset rolls forward or spends its first token", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      const resetA = clock + 48 * HOUR;
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.8, resetAt: resetA }, { left: 1 }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [
            [{ say: "Turn 1." }],
            [{ say: "Turn 2." }],
            [{ say: "Turn 3." }],
            [{ say: "Turn 4." }],
          ],
        }),
      });
      try {
        const task = await world.openTask("same");
        const firstId = task.session.sessionId;
        await world.home.press();
        await task.session.prompt("Turn 1.");

        // 15 minutes later on the same account: unused Claude group's reset_time rolls forward by
        // 15 minutes (> 5 min drift threshold), and active Gemini group has +30s jitter.
        clock += 15 * 60_000;
        world.setReport(
          clockedUsageReport(clock, { left: 0.75, resetAt: resetA + 30_000 }, { left: 1 }),
        );
        await world.home.press();
        expect(task.session.needsAccountRestart?.()).toBe(false);
        await task.session.prompt("Turn 2.");
        expect(world.launches()).toBe(1);
        expect(task.session.sessionId).toBe(firstId);

        // First token spent on the previously unused Claude group establishes its fixed anchor
        // without triggering a false switch.
        clock += 10 * 60_000;
        const claudeReset = clock + 168 * HOUR;
        world.setReport(
          clockedUsageReport(
            clock,
            { left: 0.72, resetAt: resetA },
            { left: 0.99, resetAt: claudeReset },
          ),
        );
        await world.home.press();
        expect(task.session.needsAccountRestart?.()).toBe(false);
        await task.session.prompt("Turn 3.");
        expect(world.launches()).toBe(1);
        expect(task.session.sessionId).toBe(firstId);

        // Weekly rollover after resetA has passed: still the same account.
        clock = resetA + 60_000;
        world.setReport(
          clockedUsageReport(clock, { left: 1.0 }, { left: 0.99, resetAt: claudeReset }),
        );
        await world.home.press();
        expect(task.session.needsAccountRestart?.()).toBe(false);
        await task.session.prompt("Turn 4.");
        expect(world.launches()).toBe(1);
        expect(task.session.sessionId).toBe(firstId);
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });

    it("bumps the sign-in epoch on fresh agy acp --login, keeps it on signedInAlready, and skips epoch writes for removed accounts", async () => {
      runAntigravityMultiAccount(false);
      let clock = ahead(0);
      let alreadySignedIn = true;
      const world = await switchWorld({
        now: () => clock,
        firstReport: clockedUsageReport(clock, { left: 0.8, resetAt: clock + 48 * HOUR }),
        scenario: () => ({
          resume: true,
          models: offeredModels(),
          currentModel: programChoice("model").currentValue,
          turns: [[{ say: "Turn 1." }]],
        }),
        commandScenario: () =>
          alreadySignedIn
            ? {
                acp: {
                  models: offeredModels(),
                  currentModel: programChoice("model").currentValue,
                  turns: [],
                },
              }
            : {
                acp: { auth: "required", turns: [] },
                login: {
                  stdout: "Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n",
                  readCode: true,
                  exit: 0,
                },
              },
      });
      try {
        const task = await world.openTask("login-check");
        await task.session.prompt("Turn 1.");
        const accountDir = join(world.accountsDir, ANTIGRAVITY_PROVIDER_ID, SAVED_ID);
        mkdirSync(accountDir, { recursive: true });
        const bridge = {
          notify: () => {},
          openExternal: async () => {},
          prompt: async () => "auth-code-123",
        };

        // signedInAlready: unchanged account must NOT bump epoch.
        await world.home.backend.login({
          providerId: ANTIGRAVITY_PROVIDER_ID,
          accountId: SAVED_ID,
          type: "oauth",
          dir: accountDir,
          bridge,
        });
        expect(task.session.needsAccountRestart?.()).toBe(false);

        // Fresh login via agy acp --login: DOES bump epoch and clears standing holds.
        alreadySignedIn = false;
        world.vault.modelHolds.hold(SAVED_ID, "gemini-4-hydrogen", {
          resetsAt: clock + 48 * HOUR,
          limit: GEMINI,
        });
        clock += 60_000;
        await world.home.backend.login({
          providerId: ANTIGRAVITY_PROVIDER_ID,
          accountId: SAVED_ID,
          type: "oauth",
          dir: accountDir,
          bridge,
        });
        expect(task.session.needsAccountRestart?.()).toBe(true);
        expect(world.vault.modelHolds.held(SAVED_ID, "gemini-4-hydrogen")).toBeUndefined();

        // Removing the account prevents saveEpochState from recreating its folder.
        await world.vault.remove(SAVED_ID);
        const removedEpochFile = join(
          world.accountsDir,
          ANTIGRAVITY_PROVIDER_ID,
          SAVED_ID,
          "antigravity-signin-epoch.json",
        );
        if (existsSync(removedEpochFile)) {
          // Removing the vault entry deletes the account; a subsequent login/read for a removed
          // account must not recreate antigravity-signin-epoch.json.
          const { rmSync } = await import("node:fs");
          rmSync(join(world.accountsDir, ANTIGRAVITY_PROVIDER_ID, SAVED_ID), {
            recursive: true,
            force: true,
          });
        }
        await world.home.backend.login({
          providerId: ANTIGRAVITY_PROVIDER_ID,
          accountId: SAVED_ID,
          type: "oauth",
          dir: accountDir,
          bridge,
        });
        expect(existsSync(removedEpochFile)).toBe(false);
      } finally {
        await world.closeAll();
        runAntigravityMultiAccount(true);
      }
    });
  });
});
