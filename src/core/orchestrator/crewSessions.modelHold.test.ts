import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { expect, it, vi } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { fakeBinding } from "../../../tests/helpers/fakeSession";
import { realRouting, sol, startedOnSol, waitNotes } from "../../../tests/helpers/leftModelWorld";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { type CrewMachines, NothingOpenedThere } from "../placed/crewMachines";
import type { Router } from "../routing/router";
import type { SessionSpec } from "../session/session";
import type { AccountAttachment } from "./crewSupervisorOptions";
import { ModelWaitError, NotAcceptedError, OpenedNothingError } from "./moveErrors";

fakeCrewTimersEachTest();

// Issue #1552: a later message and a reopened session must respect the same hold.
it("does not open the saved conversation when its account becomes held during binding", async () => {
  const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
  const original = fakeCrewmate({ model });
  const accounts = {
    selectForSpawn: () => "acct_max",
    reselectForResume: () => ({ accountId: "acct_max", changed: false }),
    labelOf: () => undefined,
  };
  const h = setup(original, { routedModel: model, accounts });
  const { taskId, started } = await h.supervisor.intake.commission({
    title: "Review the checkout flow",
    intent: intentOf("Review the checkout flow and report."),
  });
  await started;
  await tick();
  await endTurn(original, taskId, "Reviewed the payment retries.");
  const before = h.tasks.get(taskId);
  await h.supervisor.disposeAll();

  let standing: { since: number; resetsAt: number } | undefined;
  let providerRefuses = true;
  const opened: SessionSpec[] = [];
  const resumed = fakeCrewmate({ model });
  const fresh = reboot(
    h,
    async (spec) => {
      opened.push(spec);
      return resumed;
    },
    {
      router: h.router as unknown as Router,
      accounts,
      bind: async (account) => {
        if (providerRefuses)
          standing = { since: Date.now(), resetsAt: Date.now() + 60 * 60 * 1000 };
        return fakeBinding(account);
      },
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Claude",
        modelHeld: (account, id) =>
          account === "acct_max" && id === model.id ? standing : undefined,
      },
    },
  );
  try {
    await expect(fresh.sessions.resumeTask(taskId, "lane-resume")).rejects.toBeInstanceOf(
      ModelWaitError,
    );
    expect(opened).toHaveLength(0);
    expect(h.tasks.get(taskId)).toMatchObject({
      accountId: "acct_max",
      sessionFile: before?.sessionFile,
      worktreeDir: before?.worktreeDir,
    });

    providerRefuses = false;
    standing = undefined;
    await fresh.sessions.resumeTask(taskId, "lane-resume");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ model, binding: { accountId: "acct_max" } });
  } finally {
    await fresh.disposeAll();
  }
});

/** A task whose last turn ended on a computer that runs work, after the app restarts. */
async function endedThere(computer: {
  held: () => boolean;
  reattachOnly: boolean;
  conversationOpen: boolean;
  holder?: string;
  /** What the account rule answers once the account it ran on is turned off there. */
  accountOff?: { accountId?: string; modelHeld?: string[] };
  /** What that computer answers an open with instead of opening. */
  refuses?: () => Error;
  /** The account that computer says an open ran on; absent, as on an older one, it names none. */
  opensOn?: string;
  /** Whether that computer let go of the conversation when asked to while it is idle. */
  /** Whether its list shows the conversation open while the home holds none. */
  openUnheld?: () => boolean;
  /** Runs while the home reads that computer's accounts. */
  whileReading?: () => Promise<void>;
}) {
  const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
  const original = fakeCrewmate({ model });
  const h = setup(original, { routedModel: model });
  const { taskId, started } = await h.supervisor.intake.commission({
    title: "Review the checkout flow",
    intent: intentOf("Review the checkout flow and report."),
  });
  await started;
  await tick();
  await endTurn(original, taskId, "Reviewed the payment retries.");
  await h.supervisor.disposeAll();
  h.tasks.placement.setDevice(taskId, "mac-mini");
  const there = fakeCrewmate({ model });
  /** The conversation the next open there answers with. */
  const next = { conversation: there };
  const opened: SessionSpec[] = [];
  const factory = {
    backend: "claude" as const,
    controlProfile: PI_CONTROL_PROFILE,
    open: async (spec: SessionSpec) => {
      opened.push(spec);
      if (computer.refuses) throw computer.refuses();
      return next.conversation;
    },
  };
  const machines = {
    computers: () => [],
    folders: () => ({ work: "/work/checkout", sessions: "/work/sessions" }),
    factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
    ready: () => true,
    nameOf: () => "Mac mini",
    placeOf: () => ({ where: "on Mac mini", name: "Mac mini" }),
    accountPlace: () => undefined,
    served: async () => ({
      accounts: new Map([[CLAUDE_PROVIDER_ID, "max"]]),
      servesNow: () => true,
    }),
    signInsOf: async () => {
      await computer.whileReading?.();
      return { providers: [], quota: null, accounts: [], served: [] };
    },
    servingAccount: () => computer.opensOn,
    accountOf: () => "max@mac-mini",
    openUnheld: () => computer.openUnheld?.() ?? false,
    cutOffOf: () => undefined,
    modelHeldOf: (account: string, id: string) =>
      computer.held() && account === (computer.holder ?? "max@mac-mini") && id === model.id
        ? { since: Date.now(), resetsAt: Date.now() + 3_600_000 }
        : undefined,
    knows: () => false,
    reattachOnly: () => computer.reattachOnly,
    conversationOpen: () => computer.conversationOpen,
  } as unknown as CrewMachines;
  const supervisor = reboot(
    h,
    async () => {
      throw new Error("nothing opens on the home's own computer");
    },
    {
      router: h.router as unknown as Router,
      machines,
      // A sibling there has room, so a reopen that chose again would name it.
      accounts: {
        selectForSpawn: () => undefined,
        reselectForResume: (_taskId, accountId) => {
          if (computer.accountOff) return { ...computer.accountOff, changed: true };
          return computer.held()
            ? { accountId: "pro", changed: true }
            : { ...(accountId ? { accountId } : {}), changed: false };
        },
        labelOf: () => undefined,
      },
    },
  );
  const moveLines = () => h.tasks.timeline(taskId).filter((event) => event.data?.moved);
  return { h, supervisor, taskId, opened, there, next, moveLines };
}

// Issue #1552: a hold stops new work, never the events and report of a conversation that is
// already open, whether its computer reattaches only or, on an older version, by its open.
it.each([
  { computer: "a current", reattachOnly: true, conversationOpen: false },
  { computer: "an older", reattachOnly: false, conversationOpen: true },
])("takes back a conversation on $computer computer whose account holds its model", async (on) => {
  const { h, supervisor, taskId, opened } = await endedThere({ ...on, held: () => true });
  try {
    await supervisor.adoptPlaced(taskId);
    expect(opened.map((spec) => spec.binding)).toEqual([
      expect.objectContaining({ accountId: "max" }),
    ]);
    expect(h.tasks.get(taskId)?.deviceId).toBe("mac-mini");
    expect(supervisor.facts.laneHeld(taskId)).toBe(true);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: only a hold keeps a conversation on the account it ran on. An older computer
// moves an idle one to the account the home names, so one turned off there gives way.
it.each([
  { left: "a sibling with room", accountOff: { accountId: "pro" }, binds: "pro" },
  { left: "only siblings that hold the model", accountOff: { modelHeld: ["pro"] }, binds: "max" },
])("names $binds to an older computer whose account was turned off, with $left", async (on) => {
  const { supervisor, taskId, opened } = await endedThere({
    held: () => on.accountOff.modelHeld !== undefined,
    holder: "pro@mac-mini",
    reattachOnly: false,
    conversationOpen: true,
    accountOff: on.accountOff,
  });
  try {
    await supervisor.adoptPlaced(taskId);
    expect(opened.map((spec) => spec.binding)).toEqual([
      expect.objectContaining({ accountId: on.binds }),
    ]);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: a computer that restarted opens nothing new on an account that holds the model.
it("waits instead of opening anew there while the account holds the model, but still asks an older computer for what it holds", async () => {
  let held = true;
  const { supervisor, taskId } = await endedThere({
    held: () => held,
    reattachOnly: true,
    conversationOpen: false,
  });
  try {
    expect(await supervisor.reopenModel(taskId, "mac-mini", false)).toBe("wait");
    expect(await supervisor.reopenModel(taskId, "mac-mini", true)).toBeUndefined();
    held = false;
    expect(await supervisor.reopenModel(taskId, "mac-mini", false)).toBeUndefined();
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: only an open conversation records an account there, so a move onto one that
// holds the model is refused in the hold's words before the task lets anything go.
it("refuses a move to another account there that holds the model, saying why", async () => {
  const { h, supervisor, taskId, opened } = await endedThere({
    held: () => true,
    holder: "pro@mac-mini",
    reattachOnly: true,
    conversationOpen: false,
  });
  try {
    expect(await supervisor.moves.switchAccount(taskId, "pro@mac-mini")).toMatchObject({
      ok: false,
      said: { m: "crewmateSpentCredits" },
    });
    expect(opened).toEqual([]);
    expect(h.tasks.timeline(taskId).filter((event) => event.data?.moved)).toEqual([]);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: that computer can know of a hold the home has not heard of yet, so its refusal to
// open leaves the task on the account it ran on, with no line saying it moved.
it("says no move when the computer refuses to open on an account it knows holds the model", async () => {
  const { h, supervisor, taskId, opened } = await endedThere({
    held: () => false,
    reattachOnly: true,
    conversationOpen: false,
    refuses: () => new NothingOpenedThere("its account holds the model"),
  });
  try {
    await expect(
      supervisor.moves.switchAccount(taskId, "pro@mac-mini", {
        fromLabel: "max@example.com",
        holdsModel: true,
      }),
    ).rejects.toBeInstanceOf(OpenedNothingError);
    expect(opened.map((spec) => spec.binding)).toEqual([
      expect.objectContaining({ accountId: "pro" }),
    ]);
    expect(h.tasks.timeline(taskId).filter((event) => event.data?.moved)).toEqual([]);
  } finally {
    await supervisor.disposeAll();
  }
});

const awayFromTheHold = { fromLabel: "max@example.com", holdsModel: true as const };

// Issue #1552: a move nobody asked for cuts no background work while nothing waits for the task,
// from the moment the app starts and knows the conversation only by that computer's list,
// through taking it up, to its end.
it("leaves background work there alone before and after the app takes the conversation up", async () => {
  let unheld = true;
  const { supervisor, taskId, opened, there, moveLines } = await endedThere({
    held: () => false,
    reattachOnly: true,
    conversationOpen: true,
    openUnheld: () => unheld,
  });
  const background = (crewmate: FakeCrewmate, count: number) =>
    crewmate.emit({ type: "background_work_changed", count, tasks: [] });
  try {
    expect(
      await supervisor.moves.switchAccount(taskId, "pro@mac-mini", awayFromTheHold),
    ).toMatchObject({ ok: false, said: { m: "crewmateSwitchRunsCommands" } });
    expect(opened).toEqual([]);

    await supervisor.adoptPlaced(taskId);
    unheld = false;
    background(there, 1);
    expect(
      await supervisor.moves.switchAccount(taskId, "pro@mac-mini", awayFromTheHold),
    ).toMatchObject({ ok: false, said: { m: "crewmateSwitchRunsCommands" } });
    expect(there.disposed).toBe(false);
    expect(moveLines()).toEqual([]);

    background(there, 0);
    expect(
      await supervisor.moves.switchAccount(taskId, "pro@mac-mini", awayFromTheHold),
    ).toMatchObject({ ok: true });
    expect(opened.at(-1)?.binding).toMatchObject({ accountId: "pro" });
    expect(moveLines()).toHaveLength(1);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: that computer picks another of its accounts when the one a move names stopped
// serving, so the move is neither said nor given the task's waiting words.
it("refuses a conversation that computer opened on another account than the move named", async () => {
  const { h, supervisor, taskId, opened, there, moveLines } = await endedThere({
    held: () => false,
    reattachOnly: true,
    conversationOpen: false,
    opensOn: "max",
  });
  try {
    h.inbox.enqueue(taskId, "Now check the refunds.");
    await expect(
      supervisor.moves.switchAccount(taskId, "pro@mac-mini", awayFromTheHold),
    ).rejects.toBeInstanceOf(NotAcceptedError);
    expect(opened.map((spec) => spec.binding)).toEqual([
      expect.objectContaining({ accountId: "pro" }),
    ]);
    expect(there.disposed).toBe(true);
    expect(there.promptCalls).toEqual([]);
    expect(moveLines()).toEqual([]);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: a computer back in reach has its conversation taken up again, and an idle answer
// for the one the move began on says nothing of the one that replaced it.
it("leaves alone a conversation taken up again while the move read that computer's accounts", async () => {
  let whileReading = async () => {};
  const { supervisor, taskId, opened, there, next, moveLines } = await endedThere({
    held: () => false,
    reattachOnly: true,
    conversationOpen: true,
    whileReading: () => whileReading(),
  });
  try {
    await supervisor.adoptPlaced(taskId);
    const again = fakeCrewmate({ model: there.modelRef() });
    whileReading = async () => {
      whileReading = async () => {};
      supervisor.placedLetGo(taskId);
      next.conversation = again;
      await supervisor.adoptPlaced(taskId);
    };
    expect(
      await supervisor.moves.switchAccount(taskId, "pro@mac-mini", awayFromTheHold),
    ).toMatchObject({ ok: false, said: { m: "crewmateSwitchBusy" } });
    expect(again.disposed).toBe(false);
    expect(opened).toHaveLength(2);
    expect(moveLines()).toEqual([]);
    // Still registered: words reach it with no new open.
    await supervisor.steer.steerCrewmate(taskId, "Now check the refunds.");
    await vi.waitFor(() => expect(again.promptCalls).toHaveLength(1));
    expect(opened).toHaveLength(2);
  } finally {
    await supervisor.disposeAll();
  }
});

// Only the computer that runs work may know of the hold, and then it refuses the open.
it("records no move when a computer that runs work refuses to open after a move card click", async () => {
  const { h, supervisor, taskId } = await endedThere({
    held: () => false,
    reattachOnly: true,
    conversationOpen: false,
    refuses: () => new NothingOpenedThere("its account holds the model"),
  });
  try {
    await expect(
      supervisor.moves.switchAccount(taskId, "pro@mac-mini", { fromOffer: true }),
    ).rejects.toThrow("its account holds the model");
    expect(h.tasks.timeline(taskId).filter((event) => event.data?.moved)).toEqual([]);
  } finally {
    await supervisor.disposeAll();
  }
});

// Issue #1552: work left only accounts that hold its model says why once and waits, rather
// than trying again in silence at every sweep.
it("says once that the only accounts left hold the model, and reopens when one has room", async () => {
  const first = fakeCrewmate({ model: sol });
  const second = fakeCrewmate({ model: sol });
  let accountsNow = "both serve";
  const heldSince = Date.now();
  // Listed first, the seat resets last: the wait ends at the earlier one.
  const resets: Record<string, number> = {
    acct_seat: heldSince + 3 * 3_600_000,
    acct_pro: heldSince + 3_600_000,
  };
  let reselected = 0;
  const accounts: AccountAttachment = {
    selectForSpawn: () => "acct_max",
    reselectForResume: () => {
      reselected += 1;
      return accountsNow === "max is off, the others hold the model"
        ? { changed: true, modelHeld: ["acct_seat", "acct_pro"] }
        : { accountId: "acct_pro", changed: true };
    },
    servingState: () => accountsNow,
    labelOf: () => undefined,
  };
  const h = setup(first, { realRouter: realRouting().make, accounts });
  const taskId = await startedOnSol(h, first);
  accountsNow = "max is off, the others hold the model";
  const supervisor = reboot(h, async () => second, {
    router: h.router as unknown as Router,
    accounts,
    serveability: {
      cutOff: () => undefined,
      providerName: () => "Codex",
      modelHeld: (account, id) =>
        accountsNow === "max is off, the others hold the model" && id === sol.id && resets[account]
          ? { since: heldSince, resetsAt: resets[account] }
          : undefined,
    },
  });
  h.inbox.enqueue(taskId, "Now check the refunds.");
  for (let sweep = 0; sweep < 3; sweep += 1) {
    await supervisor.watch.sweepTaskLane(taskId, Date.now());
    await tick();
  }
  expect(reselected).toBe(1);
  expect(supervisor.facts.laneHold(taskId)).toEqual({ kind: "model", cause: "held" });
  expect(waitNotes(h, taskId)).toEqual([
    expect.stringMatching(/^Codex's extra usage is used up until /),
  ]);
  expect(second.promptCalls).toHaveLength(0);
  // The board reads the wait and its reset, as for a hold on the task's own account.
  const posture = () => {
    const record = h.tasks.get(taskId);
    return record && supervisor.postures.workPosture(record);
  };
  const paused = {
    state: "paused",
    reason: "access",
    hold: {
      class: "no_headroom",
      provider: "Codex",
      resetsAt: heldSince + 3_600_000,
      model: sol.id,
    },
  };
  expect(posture()).toEqual(paused);

  accountsNow = "pro has room";
  expect(posture()).not.toMatchObject({ state: "paused" });
  await supervisor.watch.sweepTaskLane(taskId, Date.now());
  await tick();
  expect(second.promptCalls.join("\n")).toContain("Now check the refunds.");
  expect(h.tasks.get(taskId)?.accountId).toBe("acct_pro");
  await supervisor.disposeAll();
});

// Issue #1552: the line that names a changed sign-in says what was wrong with the last one.
it.each([
  [
    "holds its model",
    true,
    "max@example.com has no usage left for this task's model, so this task moved by itself to pro@example.com",
  ],
  [
    "is turned off",
    false,
    `Task "Read the project" moved to pro@example.com - its previous account is no longer available.`,
  ],
])("says why a reopen left an account that %s", async (_case, held, line) => {
  const first = fakeCrewmate({ model: sol });
  const accounts: AccountAttachment = {
    selectForSpawn: () => "acct_max",
    reselectForResume: () => ({ accountId: "acct_pro", changed: true }),
    labelOf: (id) => (id === "acct_pro" ? "pro@example.com" : "max@example.com"),
  };
  const h = setup(first, { realRouter: realRouting().make, accounts });
  const taskId = await startedOnSol(h, first);
  const lines: string[] = [];
  const supervisor = reboot(h, async () => fakeCrewmate({ model: sol }), {
    router: h.router as unknown as Router,
    accounts,
    broadcastEvent: (event) => {
      if (event.type === "firstmate_note" && event.text) lines.push(event.text);
    },
    serveability: {
      cutOff: () => undefined,
      providerName: () => "Codex",
      modelHeld: (account, id) =>
        held && account === "acct_max" && id === sol.id
          ? { since: Date.now(), resetsAt: Date.now() + 3_600_000 }
          : undefined,
    },
  });
  await supervisor.sessions.resumeTask(taskId, "lane-resume");
  expect(lines.filter((said) => said.includes("pro@example.com"))).toEqual([line]);
  await supervisor.disposeAll();
});
