import type { CutOff } from "@shared/authFailure";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { vi } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewmate,
  intentOf,
  readPrompt,
  reboot,
  type SetupExtras,
} from "../../../tests/helpers/crewHarness";
import {
  type idleLadderHarness,
  settle,
  wakesThroughInbox,
} from "../../../tests/helpers/idleLadderHarness";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { type ModelHold, ModelHoldBook } from "../pi/modelHolds";
import type { AccountAttachment } from "./crewSupervisorOptions";
import type { AccountServeability } from "./idleLadder";

export const CLAUDE_ACCOUNT = "acct_claude";
type Standing = { class: CutOff["class"]; since: number; resetsAt?: number };

/**
 * The one Claude login as the vault answers for it (`cutOff`,
 * `noteCutOff`; AccountVault's own tests pin those): a cut-off stands
 * until a fact changes, a spent allowance until its reset, and a looser
 * cut-off never replaces one that stands.
 */
export function claudeLoginAt(clock: { now: number }) {
  let standing: Standing | undefined;
  const current = () =>
    standing?.class === "no_headroom" && (standing.resetsAt ?? 0) <= clock.now
      ? undefined
      : standing;
  // The vault's own book of model holds, over the one login's row.
  const row: { modelHolds?: Record<string, ModelHold> } = {};
  const heard = { changed: () => {} };
  const modelHolds = new ModelHoldBook({
    row: (accountId) => (accountId === CLAUDE_ACCOUNT ? row : undefined),
    save: () => {},
    changed: () => heard.changed(),
    now: () => clock.now,
  });
  const serveability: AccountServeability = {
    cutOff: (accountId) => (accountId === CLAUDE_ACCOUNT ? current() : undefined),
    modelHeld: (accountId, model) => modelHolds.held(accountId, model),
    // i18n-exempt: a stand-in vault's provider name, read by tests
    providerName: () => "Claude",
  };
  const noteCutOff = (accountId: string, cutOff: CutOff) => {
    // A credits refusal while the plan has room (`spentAllowanceHold`).
    if (cutOff.model && cutOff.resetsAt !== undefined) {
      modelHolds.hold(accountId, cutOff.model, { resetsAt: cutOff.resetsAt, creditsLeft: 0 });
      return;
    }
    if (accountId !== CLAUDE_ACCOUNT || current()) return;
    if (cutOff.class === "no_headroom") {
      if (cutOff.resetsAt === undefined || cutOff.resetsAt <= clock.now) return;
      standing = { class: cutOff.class, since: clock.now, resetsAt: cutOff.resetsAt };
      return;
    }
    standing = { class: cutOff.class, since: clock.now };
  };
  const accounts: AccountAttachment = {
    selectForSpawn: () => CLAUDE_ACCOUNT,
    // A resume keeps a withheld account: it is still connected.
    reselectForResume: (_taskId, accountId) => ({
      ...(accountId ? { accountId } : {}),
      changed: false,
    }),
    // i18n-exempt: a stand-in account's label, read by tests
    labelOf: () => "Personal",
  };
  return {
    extras: {
      accounts,
      routedModel: { provider: CLAUDE_PROVIDER_ID, id: "claude-opus" },
      serveability,
      noteCutOff,
    } satisfies SetupExtras,
    clear: () => {
      standing = undefined;
    },
    modelHolds,
    heard,
  };
}

type StoppedCrew = Awaited<ReturnType<ReturnType<typeof idleLadderHarness>["stopped"]>>;

/**
 * A fresh supervisor over the same database, on the same login (an app
 * restart): no runtime survives, the rows and the durable once-names do.
 */
export function restartOnLogin(
  harness: StoppedCrew,
  { extras }: ReturnType<typeof claudeLoginAt>,
  now: () => number,
) {
  harness.supervisor.disposeAll();
  const ops: string[] = [];
  const createCrewmate = vi.fn(async () => harness.crewmate);
  const fresh = reboot(
    { paths: harness.paths, db: harness.db, workspace: harness.workspace },
    createCrewmate,
    {
      now,
      accounts: extras.accounts,
      serveability: extras.serveability,
      noteCutOff: extras.noteCutOff,
      recordSort: (input) => input.effect?.(),
    },
  );
  return {
    ...wakesThroughInbox({ supervisor: fresh, inbox: harness.inbox, ops }),
    createCrewmate,
  };
}

const unreadNext = new WeakSet<FakeCrewmate>();

export function leaveNextPromptUnread(crewmate: FakeCrewmate): void {
  unreadNext.add(crewmate);
}

export function readingCrewmate(
  crewmate: FakeCrewmate,
  reads: (mate: FakeCrewmate) => void = readPrompt,
) {
  const prompt = crewmate.prompt;
  crewmate.prompt = (...args) => {
    const result = prompt(...args);
    if (!unreadNext.delete(crewmate)) reads(crewmate);
    return result;
  };
  return crewmate;
}

export function claudeCrewmate(reads?: (mate: FakeCrewmate) => void): FakeCrewmate {
  return readingCrewmate(
    {
      ...fakeCrewmate(),
      controlProfile: {
        ...PI_CONTROL_PROFILE,
        backgroundWork: "client",
        failureSignals: "typed",
      },
    },
    reads,
  );
}

/** Two crewmates that reported and stopped before their one login signed out. */
export async function signedOutLanes(
  { clock, stopped }: Pick<ReturnType<typeof idleLadderHarness>, "clock" | "stopped">,
  reads?: (mate: FakeCrewmate) => void,
  provisional = false,
  jobs: SetupExtras = {},
) {
  const login = claudeLoginAt(clock);
  const other = claudeCrewmate(reads);
  const harness = await stopped(
    { ...login.extras, ...jobs, crewmates: [other] },
    claudeCrewmate(reads),
  );
  const { supervisor } = harness;
  const { taskId: otherId } = await supervisor.intake.commission({
    // i18n-exempt: a stand-in task's title, read by tests
    title: "Other",
    intent: intentOf("Start"),
  });
  await settle();
  // i18n-exempt: a stand-in crewmate's report, read by tests
  await endTurn(other, otherId, "Started on the other job.");
  login.extras.noteCutOff(CLAUDE_ACCOUNT, { class: "signed_out" });
  const readCutOff = login.extras.serveability.cutOff;
  const read = vi.spyOn(login.extras.serveability, "cutOff");
  if (provisional)
    read.mockImplementation((id) => {
      const hold = readCutOff(id);
      return hold && { ...hold, provisional: true };
    });
  supervisor.reconcileCutOffs();
  read.mockRestore();
  return { login, other, otherId, harness };
}
