import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { expect, it, vi } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { fakeBinding } from "../../../tests/helpers/fakeSession";
import { claudeSwitchCard } from "./hostCards";

fakeCrewTimersEachTest();

// Issue #1552: work whose Claude sign-in holds its model moves by itself to one with room. These
// cases hold the switch open and change what it stands on meanwhile.

const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
const HOUR = 3_600_000;
const byItself = { fromLabel: "max@example.com", holdsModel: true as const };

/** A task between turns on `acct_max`, with a sibling `acct_pro` for a switch to open on. */
async function betweenTurns(turn: "ended" | "outgrew its conversation" = "ended") {
  const crewmate = fakeCrewmate({ model });
  const moved = fakeCrewmate({ model, sessionId: "s2" });
  const holds = new Map<string, { since: number; resetsAt: number }>();
  /** Runs as the switch binds its account, after it was chosen and before the conversation opens. */
  const whileOpening: { run?: () => void } = {};
  const h = setup(crewmate, {
    routedModel: model,
    crewmates: [moved],
    bind: async (account) => {
      if (account === "acct_pro") whileOpening.run?.();
      return fakeBinding(account);
    },
    accounts: {
      selectForSpawn: () => "acct_max",
      reselectForResume: (_taskId, accountId) =>
        accountId && holds.has(accountId)
          ? { changed: false, modelHeld: [accountId] }
          : { ...(accountId ? { accountId } : {}), changed: false },
      labelOf: (accountId) => (accountId === "acct_pro" ? "pro@example.com" : "max@example.com"),
    },
    serveability: {
      cutOff: () => undefined,
      providerName: () => "Claude",
      modelHeld: (account, id) => (id === model.id ? holds.get(account) : undefined),
    },
  });
  const { taskId, started } = await h.supervisor.intake.commission({
    title: "Review the checkout flow",
    intent: intentOf("Review the checkout flow and report."),
  });
  await started;
  await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
  const hold = (account: string) =>
    holds.set(account, { since: Date.now(), resetsAt: Date.now() + HOUR });
  if (turn === "ended") await endTurn(crewmate, taskId, "Reviewed the payment retries.");
  hold("acct_max");
  if (turn !== "ended") {
    crewmate.emit({
      type: "turn_failed",
      taskId,
      error: "This request exceeds the context window. Shorten it before trying again.",
      contextOverflow: true,
    });
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await tick();
    await tick();
  }
  const moveLines = () => h.tasks.timeline(taskId).filter((event) => event.data?.moved);
  return { ...h, taskId, crewmate, moved, hold, whileOpening, moveLines };
}

const suite = [{ id: "bybac1mss", description: "Run the long suite" }];
const background = (crewmate: FakeCrewmate, count: number, tasks: typeof suite) =>
  crewmate.emit({ type: "background_work_changed", count, tasks });

// Back to backlog promises that nothing wakes the task until its Start (docs/task-board.md, "Moves").
it("starts no turn on a task moved to the backlog while the switch opened its conversation", async () => {
  const { supervisor, tasks, taskId, moved, whileOpening } = await betweenTurns(
    "outgrew its conversation",
  );
  whileOpening.run = () => {
    supervisor.hostOps.moveToBacklog(taskId, { actor: "captain", via: "shell", decision: null });
  };
  expect(await supervisor.moves.switchAccount(taskId, "acct_pro", byItself)).toMatchObject({
    ok: true,
  });
  await tick();
  await supervisor.watch.sweepTaskLane(taskId, Date.now());
  await tick();
  expect(moved.promptCalls).toEqual([]);

  const parked = tasks.get(taskId);
  if (!parked) throw new Error("the task left the record");
  supervisor.hostOps.startFromBacklog(parked, "captain");
  await vi.waitFor(() => expect(moved.promptCalls).toHaveLength(1));
  expect(moved.promptCalls[0]).toContain("Review the checkout flow and report.");
});

it("leaves a client running background work alone, and moves the task once that work ends", async () => {
  const { supervisor, tasks, taskId, crewmate, sessionSpecs, moveLines } = await betweenTurns();
  // A client may also only count its background work, naming none of it.
  for (const named of [suite, []]) {
    background(crewmate, 1, named);
    expect(await supervisor.moves.switchAccount(taskId, "acct_pro", byItself)).toMatchObject({
      ok: false,
    });
  }
  expect(crewmate.disposed).toBe(false);
  expect(tasks.get(taskId)?.accountId).toBe("acct_max");
  expect(moveLines()).toEqual([]);

  background(crewmate, 0, []);
  expect(await supervisor.moves.switchAccount(taskId, "acct_pro", byItself)).toMatchObject({
    ok: true,
  });
  expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
  expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_pro" });
});

// The computer holding the conversation sees its client's work before the home hears of it.
it("asks the computer holding the client, which answers for work the home has not heard of", async () => {
  const { supervisor, tasks, taskId, crewmate } = await betweenTurns();
  let worksThere = true;
  Object.assign(crewmate, { letGoIdle: async () => !worksThere });
  expect(await supervisor.moves.switchAccount(taskId, "acct_pro", byItself)).toMatchObject({
    ok: false,
  });
  expect(crewmate.disposed).toBe(false);
  expect(tasks.get(taskId)?.accountId).toBe("acct_max");

  worksThere = false;
  await supervisor.moves.switchAccount(taskId, "acct_pro", byItself);
  expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
});

it.each(["the move by itself", "the card's Move"])(
  "keeps the task where it was when the sign-in it opens on begins to hold the model, for %s",
  async (asked) => {
    const world = await betweenTurns();
    const { supervisor, tasks, taskId, inbox, moved, sessionSpecs, moveLines } = world;
    const waits = inbox.enqueue(taskId, "Now check the refunds.");
    inbox.markDelivered([waits]);
    const notBefore = Date.now() + HOUR;
    inbox.releaseAfterProviderFailure([waits], { notBefore });
    world.whileOpening.run = () => world.hold("acct_pro");
    if (asked === "the card's Move") {
      supervisor.cards.hostCards.raiseHostCard(
        claudeSwitchCard({
          from: { id: "acct_max", label: "max@example.com" },
          to: { id: "acct_pro", label: "pro@example.com" },
          tasks: [{ id: taskId, title: "Review the checkout flow" }],
        }),
      );
      await tick();
      supervisor.cardActions.act("card-claude-switch-acct_max", "move");
      await tick();
      expect(world.events).toContainEqual(
        expect.objectContaining({
          type: "firstmate_note",
          taskId,
          said: expect.objectContaining({ m: "crewmateSpentCredits" }),
        }),
      );
    } else
      expect(await supervisor.moves.switchAccount(taskId, "acct_pro", byItself)).toMatchObject({
        ok: false,
        said: { m: "crewmateSpentCredits" },
      });
    expect(sessionSpecs).toHaveLength(1);
    expect(moved.promptCalls).toEqual([]);
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
    expect(moveLines()).toEqual([]);
    // What waits keeps the reset it was held to.
    expect(inbox.pending(taskId, notBefore - 1, { maxAttempts: 5 })).toEqual([]);
  },
);
