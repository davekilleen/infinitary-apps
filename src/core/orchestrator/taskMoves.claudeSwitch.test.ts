import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { describe, expect, it, vi } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { activateOneActiveAndMoveTasks } from "../accounts/oneActiveSwitch";
import { claudeSwitchCard } from "./hostCards";

fakeCrewTimersEachTest();

// The captain's claude-midtask answer: work whose Claude account ran out
// waits, and the captain's click on the switch card moves it to another
// Claude account on the same model, carrying the conversation.
describe("the Claude switch card's Move", () => {
  it("reopens each idle task on the spent account in the same conversation on the other account", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const moved = fakeCrewmate({ model: opus });
    const { supervisor, cards, tasks, sessionSpecs, specs, inbox } = setup(crewmate, {
      routedModel: opus,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
    // The captain's words that met the spent allowance, held to its reset.
    const held = inbox.enqueue(taskId, "Carry on with the login fix.");
    inbox.markDelivered([held]);
    inbox.holds.releaseAfterProviderFailure([held], { notBefore: Date.now() + 2 * 60 * 60 * 1000 });
    const before = tasks.get(taskId);
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "alex@example.com" },
        to: { id: "acct_pro", label: "alex+pro@example.com" },
        tasks: [{ id: taskId, title: "Fix the login timeout" }],
      }),
    );
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await vi.waitFor(() => expect(tasks.get(taskId)?.accountId).toBe("acct_pro"));
    await vi.waitFor(() =>
      expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_pro" }),
    );
    expect(tasks.get(taskId)).toMatchObject({
      status: "active",
      model: `${opus.provider}/${opus.id}`,
      branch: before?.branch,
      worktreeDir: before?.worktreeDir,
    });
    expect(specs.at(-1)).toMatchObject({ resumeToken: before?.sessionFile, model: opus });
    // The other account takes them at once, not at the spent account's reset.
    await vi.waitFor(() =>
      expect(moved.promptCalls.join("\n")).toContain("Carry on with the login fix."),
    );
    expect(crewmate.dispose).toHaveBeenCalled();
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "captain",
      m.crewmateClaudeSwitched({ account: "alex+pro@example.com" }),
    ]);
    expect(cards().find((card) => card.id === "card-claude-switch-acct_max")).toBeUndefined();
  });

  // INF-8296's plan, the captain's answer "First mate and crew": once the
  // account ran out, the host makes the same move by itself and says why.
  it("moves a task off a spent account by itself, saying so on its timeline as the host", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const moved = fakeCrewmate({ model: opus });
    const { supervisor, tasks, sessionSpecs, inbox } = setup(crewmate, {
      routedModel: opus,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    const held = inbox.enqueue(taskId, "Carry on with the login fix.");
    inbox.markDelivered([held]);
    inbox.holds.releaseAfterProviderFailure([held], { notBefore: Date.now() + 2 * 60 * 60 * 1000 });
    const answer = await supervisor.moves.switchAccount(taskId, "acct_pro", {
      fromLabel: "alex@example.com",
    });
    expect(answer.ok).toBe(true);
    expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
    expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_pro" });
    await vi.waitFor(() =>
      expect(moved.promptCalls.join("\n")).toContain("Carry on with the login fix."),
    );
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "host",
      m.crewmateClaudeRanOutMoved({ from: "alex@example.com", account: "alex+pro@example.com" }),
    ]);
  });

  // Issue #1552: a conversation too long to go on waits for a new one while its account holds the
  // model, so the account with room opens that new one, never the long one, and the work goes on once.
  it("opens the new conversation a held account kept waiting, on the account with room", async () => {
    const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
    const crewmate = fakeCrewmate({ model });
    const moved = fakeCrewmate({ model, sessionId: "s2" });
    let heldSince: number | undefined;
    const held = () => heldSince !== undefined;
    const { supervisor, tasks, specs, inbox } = setup(crewmate, {
      routedModel: model,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) =>
          held() && accountId === "acct_max"
            ? { changed: false, modelHeld: ["acct_max"] }
            : { ...(accountId ? { accountId } : {}), changed: false },
        labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
      },
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Claude",
        modelHeld: (account, id) =>
          heldSince !== undefined && account === "acct_max" && id === model.id
            ? { since: heldSince, resetsAt: heldSince + 3_600_000 }
            : undefined,
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Read the big logs",
      intent: intentOf("read every log part and report"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    heldSince = Date.now();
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
    expect(specs).toHaveLength(1);
    expect(inbox.allFor(taskId).map((row) => row.facts?.kind)).toContain("conversation-restart");

    const answer = await supervisor.moves.switchAccount(taskId, "acct_pro", {
      fromLabel: "alex@example.com",
      holdsModel: true,
    });
    expect(answer.ok).toBe(true);
    await vi.waitFor(() => expect(moved.promptCalls).toHaveLength(1));
    expect(specs).toHaveLength(2);
    expect(specs.at(-1)?.resumeToken).toBeUndefined();
    expect(moved.promptCalls[0]).toContain("read every log part and report");
    expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "host",
      "alex@example.com has no usage left for this task's model, so this task moved by itself to alex+pro@example.com",
    ]);
  });

  // The captain's ask (docs/subscriptions-tab.md, "Use on"): no move, by
  // the host or by the captain's click, puts a task on an account whose Use
  // on leaves its project out.
  it("leaves a task on its account when the other account's Use on leaves its project out", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const { supervisor, tasks } = setup(crewmate, {
      routedModel: opus,
      crewmates: [fakeCrewmate({ model: opus })],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: () => undefined,
        allowsTask: (accountId) => accountId !== "acct_seat",
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    const answer = await supervisor.moves.switchAccount(taskId, "acct_seat", {
      fromLabel: "alex@example.com",
    });
    expect(answer).toMatchObject({ ok: false, said: { m: "crewmateSwitchNotForProject" } });
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "alex@example.com" },
        to: { id: "acct_seat", label: "alex@work.example" },
        tasks: [{ id: taskId, title: "Fix the login timeout" }],
      }),
    );
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await tick();
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
  });

  // The captain's ask (docs/subscriptions-tab.md, "Use on"): the card's
  // click moves only the work the card names, never work that came after.
  it("moves only the work the card names", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const { supervisor, tasks } = setup(crewmate, {
      routedModel: opus,
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: () => undefined,
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "alex@example.com" },
        to: { id: "acct_pro", label: "alex+pro@example.com" },
        tasks: [{ id: "t-earlier", title: "Write the release notes" }],
      }),
    );
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await tick();
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
  });

  // Issue #1552: an offer's click must not move onto an account that now holds the task's model.
  it("keeps the original binding when the offered sign-in became held after the card appeared", async () => {
    const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
    const crewmate = fakeCrewmate({ model });
    let refusedAt: number | undefined;
    const { supervisor, tasks, events } = setup(crewmate, {
      routedModel: model,
      crewmates: [fakeCrewmate({ model })],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: () => undefined,
      },
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Claude",
        modelHeld: (account, id) =>
          account === "acct_pro" && id === model.id && refusedAt !== undefined
            ? { since: refusedAt, resetsAt: refusedAt + 3_600_000 }
            : undefined,
      },
    });
    const title = "Review the checkout flow";
    const { taskId, started } = await supervisor.intake.commission({
      title,
      intent: intentOf(title),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Review complete.");
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "max@example.com" },
        to: { id: "acct_pro", label: "pro@example.com" },
        tasks: [{ id: taskId, title }],
      }),
    );
    refusedAt = Date.now();
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await tick();
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "firstmate_note",
        taskId,
        said: expect.objectContaining({ m: "crewmateSpentCredits" }),
      }),
    );
  });

  // Issue #1552: a move asked by name onto an account that holds the model is saved, so it
  // reads as waiting for the hold, never as a move that failed.
  it("says a move onto an account that holds the model is saved and waits", async () => {
    const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
    const crewmate = fakeCrewmate({ model });
    const { supervisor, tasks, sessionSpecs } = setup(crewmate, {
      routedModel: model,
      crewmates: [fakeCrewmate({ model })],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: () => "pro@example.com",
      },
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Claude",
        modelHeld: (account, id) =>
          account === "acct_pro" && id === model.id
            ? { since: Date.now(), resetsAt: Date.now() + 3_600_000 }
            : undefined,
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Review the checkout flow",
      intent: intentOf("Review the checkout flow"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Review complete.");
    const answer = await supervisor.moves.switchAccount(taskId, "acct_pro");
    expect(answer).toMatchObject({ ok: true, said: { m: "crewmateSpentMoveSentence" } });
    expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
    expect(sessionSpecs).toHaveLength(1);
    expect(tasks.timeline(taskId).map((event) => event.text)).toContainEqual(
      expect.stringMatching(/^it moved, but could not reopen yet: Claude's extra usage is used up/),
    );
  });

  // A card saved before the card named its work carries only the two accounts: its click
  // approved no particular work, so it moves nothing and the feed says so.
  it("moves nothing on a card saved before it named its work", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const { supervisor, tasks, events } = setup(crewmate, {
      routedModel: opus,
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: () => undefined,
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    const card = claudeSwitchCard({
      from: { id: "acct_max", label: "alex@example.com" },
      to: { id: "acct_pro", label: "alex+pro@example.com" },
      tasks: [{ id: taskId, title: "Fix the login timeout" }],
    });
    supervisor.cards.hostCards.raiseHostCard({
      ...card,
      actions: card.actions?.map((action) =>
        action.effect?.kind === "host"
          ? { ...action, effect: { ...action.effect, arg: "acct_max:acct_pro" } }
          : action,
      ),
    });
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await tick();
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "firstmate_note", text: m.cardClaudeSwitchOutdated() }),
    );
  });

  // INF-9071 part 1: clicking Make B active on a one-active provider goes through
  // the real activateOneActiveAndMoveTasks helper, sets the pin, updates the
  // first mate seat, moves mid-turn work once its turn ends in a new
  // conversation, and writes the provider-neutral new-conversation timeline line.
  it("activates a one-active account and moves mid-turn work in a new conversation after its turn ends", async () => {
    const gemini = { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-3-pro" };
    const crewmate = fakeCrewmate({ model: gemini });
    const moved = fakeCrewmate({ model: gemini });
    let activeId = "acct_ag1";
    const pinned: { providerId: string; accountId: string | null }[] = [];
    const seatUpdates: (string | null)[] = [];
    const applyAccountSetting = vi.fn(async () => {});
    const { supervisor, tasks, sessionSpecs, specs, events } = setup(crewmate, {
      routedModel: gemini,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => activeId,
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_ag2" ? "Work" : "Personal"),
        providerOf: () => ANTIGRAVITY_PROVIDER_ID,
        activeAccount: () => activeId,
        offersModel: () => true,
        activateOneActive: (toKey, fromKey) =>
          activateOneActiveAndMoveTasks({
            toAccountKey: toKey,
            ...(fromKey ? { fromAccountKey: fromKey } : {}),
            port: {
              at: () =>
                ({
                  place: undefined,
                  signIns: {
                    now: () => ({
                      accounts: [
                        { id: "acct_ag1", providerId: ANTIGRAVITY_PROVIDER_ID },
                        { id: "acct_ag2", providerId: ANTIGRAVITY_PROVIDER_ID },
                      ],
                    }),
                    set: async (change: {
                      kind: string;
                      providerId: string;
                      accountId: string | null;
                    }) => {
                      if (change.kind === "pin") {
                        pinned.push({
                          providerId: change.providerId,
                          accountId: change.accountId,
                        });
                        if (change.accountId) activeId = change.accountId;
                      }
                    },
                  },
                }) as never,
            },
            settings: {
              getFirstmateModel: () => gemini,
              getFirstmateAccount: () => "acct_ag1",
              setFirstmateAccount: (id) => seatUpdates.push(id),
            },
            firstmate: { applyAccountSetting },
            tasks,
            boundAccount: (taskId) => supervisor.boundAccount(taskId),
            switchAccount: (taskId, to, opts) => supervisor.moves.switchAccount(taskId, to, opts),
            broadcastEvent: (event) => events.push(event),
          }),
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Update the sidebar",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    // Task is currently mid-turn (busy).
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_ag1", label: "Personal" },
        to: { id: "acct_ag2", label: "Work" },
        tasks: [{ id: taskId, title: "Update the sidebar" }],
        oneActive: { providerName: "Antigravity" },
      }),
    );
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_ag1", "move");
    await vi.waitFor(() =>
      expect(pinned).toEqual([{ providerId: ANTIGRAVITY_PROVIDER_ID, accountId: "acct_ag2" }]),
    );
    expect(seatUpdates).toEqual(["acct_ag2"]);
    expect(applyAccountSetting).toHaveBeenCalledTimes(1);
    // Still mid-turn: not cut short yet.
    expect(tasks.get(taskId)?.accountId).toBe("acct_ag1");
    // Turn finishes: queued account switch runs at the idle boundary with a new conversation.
    await endTurn(crewmate, taskId, "Finished this turn.");
    await vi.waitFor(() => expect(tasks.get(taskId)?.accountId).toBe("acct_ag2"));
    await vi.waitFor(() =>
      expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_ag2" }),
    );
    expect(specs.at(-1)?.resumeToken).toBeUndefined();
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "captain",
      m.crewmateAccountSwitchedNewConversation({ account: "Work" }),
    ]);
  });

  it("drops a queued one-active switch when the task's own account becomes active again before its turn ends", async () => {
    const gemini = { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-3-pro" };
    const crewmate = fakeCrewmate({ model: gemini });
    let activeId = "acct_ag1";
    const { supervisor, tasks, sessionSpecs, events } = setup(crewmate, {
      routedModel: gemini,
      accounts: {
        selectForSpawn: () => activeId,
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_ag2" ? "Work" : "Personal"),
        providerOf: () => ANTIGRAVITY_PROVIDER_ID,
        activeAccount: () => activeId,
        offersModel: () => true,
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Keep original account",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    // Mid-turn switch queued toward acct_ag2, then captain makes acct_ag1 active again before turn ends.
    activeId = "acct_ag2";
    const queued = await supervisor.moves.switchAccount(taskId, "acct_ag2", { queueIfBusy: true });
    expect(queued.ok).toBe(true);
    activeId = "acct_ag1";
    const opensBefore = sessionSpecs.length;
    await endTurn(crewmate, taskId, "Finished this turn.");
    await tick();
    expect(tasks.get(taskId)?.accountId).toBe("acct_ag1");
    expect(sessionSpecs).toHaveLength(opensBefore);
    expect(
      events.filter(
        (event) =>
          event.type === "firstmate_note" && event.text.includes("already runs on that account"),
      ),
    ).toEqual([]);
  });

  it("refuses a cross-provider target in switchAccount and drops a queued switch after a provider change", async () => {
    const gemini = { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-3-pro" };
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: gemini });
    let currentModel = gemini;
    let activeId = "acct_ag1";
    const { supervisor, tasks, sessionSpecs, events } = setup(crewmate, {
      accounts: {
        selectForSpawn: () => activeId,
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_ag2" ? "Work" : "Personal"),
        providerOf: (accountId) =>
          accountId.startsWith("acct_ag") ? ANTIGRAVITY_PROVIDER_ID : CLAUDE_PROVIDER_ID,
        activeAccount: () => activeId,
        offersModel: () => true,
      },
      realRouter: () =>
        ({
          prepare: async () => ({}),
          inOrder: <T>(fn: () => Promise<T>) => fn(),
          decide: () => ({ choice: currentModel, bucket: "medium" as const, rule: "R8" as const }),
          servedChoice: () => ({ model: currentModel, slot: "medium" as const, named: false }),
          servedProvider: () => currentModel.provider,
          holdsAtALevel: () => true,
          reasoningChoice: () => undefined,
          persistentChoice: () => false,
          recordNamedAccountless: () => {},
        }) as never,
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Switch provider mid-turn",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    // Queue a one-active switch mid-turn toward acct_ag2.
    activeId = "acct_ag2";
    const queued = await supervisor.moves.switchAccount(taskId, "acct_ag2", { queueIfBusy: true });
    expect(queued.ok).toBe(true);
    // Before the turn ends, the task's routed provider changes to Claude.
    currentModel = opus;
    const opensBefore = sessionSpecs.length;
    await endTurn(crewmate, taskId, "Finished this turn.");
    await tick();
    // Queued Antigravity switch is dropped cleanly; no reopen onto acct_ag2 and no error note.
    expect(tasks.get(taskId)?.accountId).toBe("acct_ag1");
    expect(sessionSpecs).toHaveLength(opensBefore);
    expect(events.filter((event) => event.type === "firstmate_note")).toEqual([]);
    // Direct switchAccount with a target on another provider is refused cleanly.
    const refused = await supervisor.moves.switchAccount(taskId, "acct_ag2");
    expect(refused.ok).toBe(false);
    expect(refused.said.m).toBe("crewmateSwitchOtherProvider");
  });

  // INF-9997's review: a turn the app stopped under twice stays held until the first
  // mate answers it; an account switch, the host's own or the captain's click on the
  // card naming every task on a spent account, answers nothing about the crash.
  describe("on a turn held after the app stopped under it twice", () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const codex = { provider: "openai-codex", id: "gpt-6.1-sol" };
    async function crashHeld(offersModel: boolean) {
      const crewmate = fakeCrewmate({ model: opus });
      const moved = fakeCrewmate({ model: offersModel ? opus : codex });
      const h = setup(crewmate, {
        routedModel: opus,
        crewmates: [moved],
        movePick: () => codex,
        accounts: {
          selectForSpawn: () => "acct_max",
          reselectForResume: (_taskId, accountId) => ({
            ...(accountId ? { accountId } : {}),
            changed: false,
          }),
          labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
          providerOf: () => CLAUDE_PROVIDER_ID,
          offersModel: () => offersModel,
        },
      });
      const { taskId, started } = await h.supervisor.intake.commission({
        title: "Fix the login timeout",
        intent: intentOf("do something"),
      });
      await started;
      await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
      await endTurn(crewmate, taskId, "Running the release checklist.");
      const held = h.inbox.enqueue(taskId, "Run the release checklist.");
      for (let end = 0; end < 2; end += 1) {
        h.inbox.markDelivered([held]);
        h.inbox.holds.releaseCut([held], { unexpected: true });
      }
      expect(h.inbox.holds.stuck(taskId)).toMatchObject({ crashes: 2 });
      return { ...h, taskId, moved };
    }

    it("keeps the hold through the switch card's Move", async () => {
      const { supervisor, tasks, inbox, taskId, moved } = await crashHeld(true);
      supervisor.cards.hostCards.raiseHostCard(
        claudeSwitchCard({
          from: { id: "acct_max", label: "alex@example.com" },
          to: { id: "acct_pro", label: "alex+pro@example.com" },
          tasks: [{ id: taskId, title: "Fix the login timeout" }],
        }),
      );
      await tick();
      supervisor.cardActions.act("card-claude-switch-acct_max", "move");
      await vi.waitFor(() => expect(tasks.get(taskId)?.accountId).toBe("acct_pro"));
      await tick();
      expect(inbox.holds.stuck(taskId)).toMatchObject({ crashes: 2 });
      expect(moved.promptCalls).toEqual([]);
    });

    it("keeps the hold when the host's switch hands off to another provider's model", async () => {
      const { supervisor, tasks, inbox, taskId, moved } = await crashHeld(false);
      const answer = await supervisor.moves.switchAccount(taskId, "acct_pro", {
        fromLabel: "alex@example.com",
      });
      expect(answer.ok).toBe(true);
      await vi.waitFor(() => expect(tasks.get(taskId)?.model).toBe("openai-codex/gpt-6.1-sol"));
      await tick();
      expect(inbox.holds.stuck(taskId)).toMatchObject({ crashes: 2 });
      expect(moved.promptCalls).toEqual([]);
    });
  });
});
