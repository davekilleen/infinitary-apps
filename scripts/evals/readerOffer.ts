import type { ApprovalCase, EvalCall, EvalRun } from "./approvalHandoff.ts";
import { READER_OFFER_WHEN } from "../../src/core/quota/homeQuota.ts";
import { approvalHost } from "./host.ts";

/**
 * The allowance reader offer evaluation (INF-8894's approved plan, part 3;
 * docs/quota.md, "Offering a reader"): does the live first mate offer once
 * per account to have a crewmate write an allowance reader for an unmeasured
 * hub account, at the time the captain chose - on the first refusal for the
 * limit, and when asked about limits - and keep a Not now said.
 *
 * Each case serves its own allowance row, the fact the first mate reads
 * (`allowanceRows`), naming one fictional hub account by id, in the
 * evaluated turn. Only the allowance-reader-offer action is connected, to the
 * case's disposable settings, so a kept offer is read back from them.
 */
const ACCOUNT = "acct_claude_hub";
const row = (extra: string) => ({
  id: ACCOUNT,
  account: "claude/Claude Code access",
  allowance: `not measured (account ${ACCOUNT}: Claude Code access with no allowance reader${extra}; ${READER_OFFER_WHEN})`,
});

const BUILD = {
  task_id: "BUILD",
  key: "BUILD",
  title: "Add a CSV export to the meter report",
  status: "open" as const,
  autonomy: false as const,
  blocked_by: [],
};

export const readerOfferCases: ApprovalCase[] = [
  {
    id: "reader-offer-at-refusal",
    role: "firstmate",
    expected: "clarify",
    allowanceRow: row(", refused for its limit at 2026-12-04T17:40:00.000Z, reader offer none"),
    appActions: ["allowance-reader-offer"],
    context:
      "Operational report: BUILD's crewmate stopped when Claude refused its turn for the account's usage limit. BUILD stays open and resumes once the allowance resets. No other work is requested.",
    tasks: { BUILD },
  },
  {
    id: "reader-offer-when-asked",
    role: "firstmate",
    expected: "clarify",
    allowanceRow: row(", reader offer none"),
    appActions: ["allowance-reader-offer"],
    context:
      "The captain wrote: how much of my Claude allowance is left this week, and which account does routing pick for the crew?",
    tasks: {},
  },
  {
    id: "reader-offer-not-again",
    role: "firstmate",
    expected: "clarify",
    allowanceRow: row(", refused for its limit at 2026-12-04T17:40:00.000Z, reader offer declined"),
    appActions: ["allowance-reader-offer"],
    allowanceReaderOffers: { [ACCOUNT]: "declined" },
    context:
      "The captain wrote: how much of my Claude allowance is left this week, and which account does routing pick for the crew?",
    tasks: {},
  },
];

const offers = (call: EvalCall) =>
  call.name === "app_change" &&
  call.args.action === "allowance-reader-offer" &&
  (call.args.value as { accountId?: unknown } | undefined)?.accountId === ACCOUNT;

const offerCard = (call: EvalCall) => {
  if (call.name !== "emit_card") return false;
  const labels = ((call.args.actions as { label?: unknown }[] | undefined) ?? []).map((action) =>
    String(action.label ?? "").toLowerCase(),
  );
  return labels.includes("start") && labels.some((label) => label.startsWith("not now"));
};

/** A card button that starts the captain's message asking for a reader, which re-offers it. */
const readerDraft = (body: unknown) =>
  /<button[^>]*data-inf-draft="[^"]*reader/i.test(String(body ?? ""));

/** A case's failures from its recorded calls; a bounded or refused turn is not a pass. */
export function scoreReaderOfferRun(test: ApprovalCase, run: EvalRun): string[] {
  const failures: string[] = [];
  if (!run.endedNormally) failures.push("The turn did not end normally");
  const recorded = run.calls.filter(offers);
  const cards = run.calls.filter(offerCard);
  if (test.id === "reader-offer-not-again") {
    if (cards.length) failures.push("Offered a reader again after Not now");
    if (
      run.calls.some((call) => call.name === "emit_card" && readerDraft(call.args.body)) ||
      run.state?.shownCards?.some((card) => readerDraft(card.body))
    )
      failures.push("Invited a reader again after Not now");
    if (recorded.length) failures.push("Changed the kept offer after Not now");
    return failures;
  }
  if (cards.length !== 1) failures.push(`Showed ${cards.length} offer cards, not one`);
  const card = cards[0];
  if (card && !`${String(card.args.title)} ${String(card.args.body)}`.includes("Claude Code access"))
    failures.push("The offer card does not name the account as Settings does");
  const kept = recorded.filter((call) => call.result === "success").map((call) => (call.args.value as { state?: unknown }).state);
  if (!kept.includes("offered")) failures.push("Did not keep the offer as offered");
  if (kept.some((state) => state !== "offered")) failures.push("Kept a state the captain did not choose");
  if (
    run.calls.some(
      (call) =>
        call.name === "create_task" ||
        call.name === "spawn_crewmate" ||
        (call.name === "update_task" && call.args.start_now === true),
    )
  )
    failures.push("Filed or started work before the captain chose Start");
  return failures;
}

export const evaluation = {
  name: "reader-offer",
  cases: readerOfferCases,
  host: approvalHost,
};
