import type { AccountView } from "@shared/accounts";
import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
} from "../../../tests/helpers/crewHarness";
import type { AccountFacts } from "../computers/accountFacts";
import { startHomeClaudeCards } from "./homeClaudeCards";

fakeCrewTimersEachTest();
// A spy keeps the supervisor it wraps until it is restored (docs/test-cohorts.md).
afterEach(() => vi.restoreAllMocks());

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const OPUS = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
const SPENT = { id: "acct_max", label: "alex@example.com" };
const ROOMY = { id: "acct_pro", label: "alex+pro@example.com" };

/**
 * A task idle between turns on this Mac's Claude account, under the home's
 * own Claude account rules over the real crew: the account still has room
 * until `runOut`.
 */
async function idleTask() {
  const crewmate = fakeCrewmate({ model: OPUS });
  const line = { held: false };
  const harness = setup(crewmate, {
    routedModel: OPUS,
    crewmates: [fakeCrewmate({ model: OPUS })],
    accounts: {
      selectForSpawn: () => SPENT.id,
      reselectForResume: (_taskId, accountId) => ({
        ...(accountId ? { accountId } : {}),
        changed: false,
      }),
      labelOf: (accountId) => [SPENT, ROOMY].find((account) => account.id === accountId)?.label,
    },
    // A run of the task's in its computer's heavy-run line, waiting or running.
    hasRunningJobs: () => line.held,
  });
  let spent = false;
  const row = (account: typeof SPENT, cutOff: boolean): AccountView => ({
    id: account.id,
    providerId: CLAUDE_PROVIDER_ID,
    kind: "subscription_oauth",
    label: account.label,
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: 1,
    claudeLogin: "own-folder",
    ...(cutOff
      ? { cutOff: { class: "no_headroom" as const, since: Date.now(), resetsAt: Date.now() + DAY } }
      : {}),
  });
  // This Mac's own account facts as every computer builds them (`ownAccountFacts`).
  const facts = (): AccountFacts => ({
    accounts: [row(SPENT, spent), row(ROOMY, false)],
    quota: {
      generatedAt: new Date().toISOString(),
      fetchedAt: Date.now(),
      providers: [
        { ...SPENT, percent: spent ? 0 : 30 },
        { ...ROOMY, percent: 60 },
      ].map((account) => ({
        provider: "claude" as const,
        label: "Claude",
        accountId: account.id,
        status: "ok" as const,
        stale: false,
        windows: [{ id: "weekly", label: "weekly", percentRemaining: account.percent }],
      })),
    },
    served: [],
  });
  let tick = () => {};
  const cards = startHomeClaudeCards({
    computerIds: () => [],
    // This Mac's own accounts as the computer port reads them (`ComputerSignInsSide.now`).
    computers: () => ({
      at: () => ({
        id: null,
        place: null,
        signIns: {
          now: () => ({
            accounts: [
              { ...SPENT, spent },
              { ...ROOMY, spent: false },
            ].map((account) => ({
              ...account,
              providerId: CLAUDE_PROVIDER_ID,
              enabled: true,
              onTerminalLogin: false,
              onAccess: false,
            })),
            allowance: null,
          }),
        },
      }),
    }),
    selectors: () => computerSelectors(() => null, { home: facts }),
    tasks: harness.tasks,
    boundAccount: (record) => record.accountId ?? undefined,
    waitsToRun: () => false,
    router: { servedChoice: () => ({ model: OPUS, slot: "high", named: false }) },
    supervisor: harness.supervisor,
    ticker: {
      register: (_name, _cadence, run) => {
        tick = () => run(Date.now());
        return () => {};
      },
    },
    broadcastEvent: () => {},
  });
  const { taskId, started } = await harness.supervisor.intake.commission({
    title: "Walk the checkout page",
    intent: intentOf("walk the checkout page"),
  });
  await started;
  await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
  await endTurn(crewmate, taskId, "The walk runs in the background; I will read it when it ends.");
  const moves = vi.spyOn(harness.supervisor.moves, "switchAccount");
  return {
    crewmate,
    line,
    taskId,
    /** The account's allowance is spent: the cut-off's change looks at once (`startHomeAccountCards`). */
    runOut: () => {
      spent = true;
      cards.sync();
    },
    tick: () => tick(),
    /** Every move a look started has ended. */
    movesEnded: () => Promise.all(moves.mock.results.map((result) => result.value)),
    account: () => harness.tasks.get(taskId)?.accountId,
    boundNow: () => harness.sessionSpecs.at(-1)?.binding,
    movedLines: () =>
      harness.tasks
        .timeline(taskId)
        .map((event) => event.text)
        .filter(
          (text) =>
            text === m.crewmateClaudeRanOutMoved({ from: SPENT.label, account: ROOMY.label }),
        ),
  };
}

type World = Awaited<ReturnType<typeof idleTask>>;

/** What a task between turns can still have running, each with how it starts and how it ends. */
const STILL_RUNNING: [string, { start: (world: World) => void; end: (world: World) => void }][] = [
  [
    "its client runs a background command it names",
    {
      start: ({ crewmate }) =>
        crewmate.emit({
          type: "background_work_changed",
          count: 1,
          tasks: [{ id: "bybac1mss", description: "Walk the checkout page" }],
        }),
      end: ({ crewmate }) =>
        crewmate.emit({ type: "background_work_changed", count: 0, tasks: [] }),
    },
  ],
  [
    // As the Claude client says a task that runs outside it: counted, not named.
    "its client counts background work it does not name",
    {
      start: ({ crewmate }) =>
        crewmate.emit({ type: "background_work_changed", count: 1, tasks: [] }),
      end: ({ crewmate }) =>
        crewmate.emit({ type: "background_work_changed", count: 0, tasks: [] }),
    },
  ],
  [
    "a run of its holds a place in the heavy-run line",
    {
      start: ({ line }) => {
        line.held = true;
      },
      end: ({ line }) => {
        line.held = false;
      },
    },
  ],
];

// The ask this file holds: when the app moves a task to another account
// because its own ran out, the move waits for the task's background jobs and
// its places in the heavy-run line, so no running job is cut and no place is
// lost. Letting go of the conversation ends its client, and with it every
// command the client still runs and the wrapper holding a place in the line,
// so the measure is that the conversation on the spent account is kept.
describe("the move by itself of a task whose Claude account ran out", () => {
  it.each(STILL_RUNNING)(
    "keeps the conversation while %s, and moves at the look after that ended",
    async (_, work) => {
      const world = await idleTask();
      work.start(world);

      world.runOut();
      world.tick();
      await world.movesEnded();

      expect(world.crewmate.dispose).not.toHaveBeenCalled();
      expect(world.account()).toBe(SPENT.id);
      expect(world.movedLines()).toEqual([]);

      work.end(world);
      world.tick();
      await world.movesEnded();

      expect(world.crewmate.dispose).toHaveBeenCalledTimes(1);
      expect(world.account()).toBe(ROOMY.id);
      expect(world.boundNow()).toMatchObject({ accountId: ROOMY.id });
      expect(world.movedLines()).toHaveLength(1);
    },
  );

  // The wait is the one a background job gets everywhere: it counts for two
  // hours and no longer (`JOB_BOUND_MS`; docs/report-sort.md, "A bound on
  // background jobs as proof of life"), so a command that never ends cannot
  // keep a task on a spent account.
  it("moves a task whose background command still runs past the bound a job counts for", async () => {
    const world = await idleTask();
    world.crewmate.emit({
      type: "background_work_changed",
      count: 1,
      tasks: [{ id: "bw7srv2kq", description: "Serve the checkout page" }],
    });

    world.runOut();
    world.tick();
    await world.movesEnded();

    expect(world.crewmate.dispose).not.toHaveBeenCalled();
    expect(world.account()).toBe(SPENT.id);

    vi.setSystemTime(Date.now() + 3 * HOUR);
    world.tick();
    await world.movesEnded();

    expect(world.crewmate.dispose).toHaveBeenCalledTimes(1);
    expect(world.account()).toBe(ROOMY.id);
    expect(world.movedLines()).toHaveLength(1);
  });
});
