import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { type PlacedEventRecord, type PlacedSpec, workRequests } from "@shared/work";
import { WORK_SAVE_ORDER } from "@shared/workUpdate";
import { expect, it, vi } from "vitest";
import type { AgyScenario } from "../../../tests/helpers/agyStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { startComputerAccounts } from "../helper/accounts";
import { bindHere, ownAccounts } from "../helper/conversations";
import { PlacedTasks } from "../helper/placedTasks";
import { SessionHost } from "../helper/sessionHost";
import { antigravityAvailableModels } from "./antigravityModels";
import { ANTIGRAVITY_ON_COMPUTERS } from "./placedContract";

// Five times the slowest case's fastest run on the Linux check machine
// (1.6 s), rounded up (docs/test-cohorts.md, "Budgets").
vi.setConfig({ testTimeout: 10_000 });

/** The stand-in program, its scenario and its logs under `root`, and the computer's accounts over it. */
async function computerWith(root: string, acp: AgyScenario) {
  const scenario = join(root, "scenario.json");
  const cmdScenario = join(root, "cmd-scenario.json");
  const log = join(root, "acp.jsonl");
  const cmdLog = join(root, "cmd.jsonl");
  writeFileSync(scenario, JSON.stringify(acp));
  writeFileSync(
    cmdScenario,
    JSON.stringify({
      login: {
        stdout: "https://accounts.google.com/o/oauth2/auth?client_id=agy \n",
        readCode: true,
        exit: 0,
      },
      acp,
    }),
  );
  const helpers = join(import.meta.dirname, "../../../tests/helpers");
  const program = () => ({
    command: process.execPath,
    args: [join(helpers, "agyCommandStandIn.ts"), cmdScenario, cmdLog],
  });
  const launch = () => ({
    command: process.execPath,
    args: [join(helpers, "agyStandIn.ts"), scenario, log],
  });
  const accounts = await startComputerAccounts({
    dataDir: root,
    clock: false,
    onAllowance: () => {},
    antigravity: { program, launch, readUsage: async () => ({ status: "missing" }) },
  });
  const signIn = async () => {
    const account = await accounts.vault.add(ANTIGRAVITY_PROVIDER_ID, "oauth", {
      prompt: async () => "4/0Abc-helper-code",
      openExternal: async () => {},
      notify: () => {},
      signal: new AbortController().signal,
    });
    const binding = accounts.vault.binding(account.id);
    expect(binding.via).toBe("antigravity-folder");
    return { account, geminiDir: binding.via === "antigravity-folder" ? binding.geminiDir : "" };
  };
  return { log, cmdLog, accounts, signIn };
}

it("admits a new Antigravity session only with a compatible home and serving own sign-in; reattaches and defers replay across downgrade (approved work-computer plan)", async () => {
  const root = scratchDir("infinitary-placed-agy-admission-");
  const [model] = antigravityAvailableModels();
  if (!model) throw new Error("The shipped Antigravity catalog is empty.");
  const { log, cmdLog, accounts, signIn } = await computerWith(root, {
    models: [model],
    currentModel: model.id,
    resume: true,
    turns: [[{ wait: "cancel" }]],
  });
  let compatible = false;
  const events: PlacedEventRecord[] = [];
  const incompatible: number[] = [];
  const tasks = new PlacedTasks(root);
  const host = new SessionHost({
    tasks,
    homeChanges: () => (compatible ? [ANTIGRAVITY_ON_COMPUTERS] : []),
    factories: { antigravity: accounts.antigravitySessions },
    bind: (binding) => bindHere(binding, accounts),
    accounts: ownAccounts(
      async () => accounts,
      () => {},
    ),
    ask: async (channel, args) => {
      if (channel !== "inf:work:events") throw new Error(`Unexpected helper request: ${channel}`);
      const [{ events: batch }] = workRequests["inf:work:events"].request.parse(args);
      if (!compatible) {
        const unknown = batch.filter(
          ({ event }) => event.type === "turn_ended" && event.state?.backend === "antigravity",
        );
        incompatible.push(...unknown.map(({ seq }) => seq));
        if (unknown.length > 0)
          throw new Error("The old home cannot decode Antigravity session state.");
      }
      events.push(...batch);
      const last = batch.at(-1)?.seq ?? 0;
      return { kept: last, through: last };
    },
  });
  const task = "print-proof";
  const spec: PlacedSpec = {
    binding: { backend: "antigravity" },
    model,
    thinking: { level: "medium" },
    instructions: "Check the print alignment.",
    tools: [],
    appCommandTool: true,
  };
  const open = (orderId: string, reattach = false) =>
    host.answer("inf:session:open", [
      { orderId, task, spec: { ...spec, ...(reattach ? { reattach } : {}) } },
    ]);
  try {
    compatible = true;
    await expect(open("missing")).rejects.toThrow(/not signed in/i);
    const { account, geminiDir } = await signIn();
    const cmdEntries = readFileSync(cmdLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(cmdEntries).toContainEqual(
      expect.objectContaining({
        args: ["acp", "--login", "--gemini-dir", geminiDir],
        env: expect.objectContaining({
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          AGY_CLI_HIDE_ACCOUNT_INFO: "true",
        }),
      }),
    );
    accounts.vault.setEnabled(account.id, false);
    await expect(open("disabled")).rejects.toThrow(/not signed in/i);
    accounts.vault.setEnabled(account.id, true);
    compatible = false;
    await expect(open("older-home")).rejects.toThrow(/update the first mate/i);
    compatible = true;
    const first = await open("open");
    expect(first).toMatchObject({ state: { backend: "antigravity", accountId: account.id } });
    const acpEntries = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(acpEntries).toContainEqual(
      expect.objectContaining({
        fileTokenStorage: "1",
        tokenLink: join(geminiDir, "antigravity-cli", "antigravity-oauth-token"),
      }),
    );
    await host.answer("inf:session:prompt", [
      { orderId: "prompt", task, text: "Check the footer alignment." },
    ]);
    await expect
      .poll(
        () => existsSync(log) && readFileSync(log, "utf8").includes('"method":"session/prompt"'),
      )
      .toBe(true);
    accounts.vault.noteCutOff(account.id, { class: "signed_out" });
    const attached = await open("reattach", true);
    expect(attached).toMatchObject({ state: { streaming: true, accountId: account.id } });
    compatible = false;
    expect(await open("older-reattach", true)).toEqual({ needsOpen: true });
    await expect(host.answer(WORK_SAVE_ORDER, [])).rejects.toThrow(/update the first mate/i);
    await host.answer("inf:session:abort", [{ orderId: "stop", task }]);
    await expect
      .poll(() => tasks.outbox(task, 0).find(({ event }) => event.type === "turn_ended")?.seq)
      .toEqual(expect.any(Number));
    expect(events.some(({ event }) => event.type === "turn_ended")).toBe(false);
    await expect(host.answer(WORK_SAVE_ORDER, [])).rejects.toThrow(/update the first mate/i);
    expect(incompatible).toEqual([]);
    compatible = true;
    host.reached();
    await expect
      .poll(() => events.filter(({ event }) => event.type === "turn_ended"))
      .toHaveLength(1);
    expect(events.map(({ seq }) => seq)).toEqual(events.map((_, index) => index + 1));
    await expect(
      host.answer("inf:session:open", [{ orderId: "signed-out", task: "next-print-proof", spec }]),
    ).rejects.toThrow(/not signed in/i);
  } finally {
    await host.close();
    accounts.close();
  }
});

// Intent: a worker's turn is dated in the conversation that ran it (docs/task-record.md, "What is
// kept of each turn"), though its program could not reopen the one before and began another.
it("names, after a crash, the conversation the last request went to, and none when that was not kept", async () => {
  const root = scratchDir("infinitary-placed-agy-renewal-");
  const [model] = antigravityAvailableModels();
  if (!model) throw new Error("The shipped Antigravity catalog is empty.");
  const { log, accounts, signIn } = await computerWith(root, {
    models: [model],
    currentModel: model.id,
    resume: true,
    keepsStore: true,
    turns: [[{ say: "The margins match." }], [{ exit: 1 }], [{ wait: "cancel" }]],
  });
  const task = "print-proof";
  const tasks = new PlacedTasks(root);
  const over = (kept: PlacedTasks) =>
    new SessionHost({
      tasks: kept,
      homeChanges: () => [ANTIGRAVITY_ON_COMPUTERS],
      factories: { antigravity: accounts.antigravitySessions },
      bind: (binding) => bindHere(binding, accounts),
      accounts: ownAccounts(
        async () => accounts,
        () => {},
      ),
      ask: async () => {
        throw new Error("The home is out of reach.");
      },
      log: () => {},
    });
  const host = over(tasks);
  const ends = (kept: PlacedTasks) =>
    kept.outbox(task, 0).flatMap(({ event }) => (event.type === "turn_ended" ? [event] : []));
  const prompts = () =>
    existsSync(log) ? readFileSync(log, "utf8").split('"method":"session/prompt"').length - 1 : 0;
  const ask = (turn: number) =>
    host.answer("inf:session:prompt", [
      { orderId: `prompt-${turn}`, task, text: "Check the footer alignment." },
    ]);
  try {
    await signIn();
    const spec: PlacedSpec = {
      binding: { backend: "antigravity" },
      model,
      thinking: { level: "medium" },
      instructions: "Check the print alignment.",
      tools: [],
    };
    await host.answer("inf:session:open", [{ orderId: "open", task, spec }]);
    await ask(1);
    await expect.poll(() => ends(tasks)).toHaveLength(1);
    const [{ conversation: first } = {}] = ends(tasks);
    expect(first).toEqual(expect.any(String));
    // Its program loses that conversation and stops, so the next turn opens another.
    const stored = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) =>
      path.endsWith(`${first}.db`),
    );
    expect(stored).toHaveLength(1);
    for (const path of stored) rmSync(join(root, path));
    await ask(2);
    await expect.poll(() => ends(tasks)).toHaveLength(2);
    const before = tasks.state(task);
    await ask(3);
    await expect.poll(prompts).toBe(3);
    // Read from the disk, where its writer's thread puts it a moment after `tasks` knows it.
    const saved = () => new PlacedTasks(root).state(task);
    await expect.poll(() => saved().conversation).not.toBe(before.conversation);
    const renewed = saved().conversation;
    expect(renewed).toEqual(expect.any(String));
    expect(renewed).not.toBe(first);

    // What the disk holds as the computer loses power, its state newer or older than its events:
    // from before the turn, or from an earlier request of it that went to the first conversation.
    const now = saved();
    const asked = tasks
      .outbox(task, before.seq)
      .find(({ event }) => event.type === "request_started");
    for (const [state, named] of [
      [undefined, renewed],
      [before, null],
      [{ ...now, seq: (asked?.seq ?? 0) - 1, conversation: first ?? undefined }, null],
    ] as const) {
      const crashed = scratchDir("infinitary-placed-agy-crash-");
      cpSync(join(root, "tasks"), join(crashed, "tasks"), { recursive: true });
      const kept = new PlacedTasks(crashed);
      if (state) kept.writeState(task, state);
      await over(kept).close();
      expect(ends(kept)).toHaveLength(3);
      expect(ends(kept).at(-1)).toMatchObject({ turn: 3, outcome: "interrupted" });
      expect(ends(kept).at(-1)?.conversation).toBe(named);
    }
  } finally {
    await host.close();
    accounts.close();
  }
});
