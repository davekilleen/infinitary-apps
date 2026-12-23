import type { CardDraft } from "@shared/cardDrafts";
import { type Card, type CardAction, cardSchema } from "@shared/cards";
import { describe, expect, it } from "vitest";
import { cardClickHolds } from "../orchestrator/automaticChoice";
import type { TaskRecord } from "../storage/taskRecords";
import { type VoiceCardHost, voiceCardAct } from "./voiceCardActs";

/**
 * Formal verification, bounded check (INF-15545 and INF-15546, parts
 * voice-picks-buttons and voice-held-presses of INF-15533's approved plan):
 * "It runs only on the card in front at its version", and a button held for
 * the captain's click runs only after the captain's spoken yes, except the
 * click-only kinds, which never run by voice. The rule: a call's voice press
 * reaches a card's choice only for the card in front of the window holding
 * the call, at the version the voice read, on a button that version shows;
 * a button carrying an effect, a care level, a marked yes (allows) or a
 * put-off (until), any button of a card a live validation request waits on,
 * and the Decline of a step only the captain can do (a required action) only
 * get ready (armed) until the call confirms the yes; and a click-only button
 * (here an Open Settings effect no window receives) is refused even
 * confirmed. The call's own order rule for that confirm is in
 * heldPress.bounded.test.ts. On a phone's call (INF-15547, part
 * voice-phone-calls), the voice never presses a button the phone's own tap
 * leaves to the computer, a task's browser hand-off and a Secrets decision
 * here, even confirmed.
 *
 * Every case up to the bound runs on the real `voiceCardAct` and the real
 * reader of what a card's task holds (`cardClickHolds`): three cards, each at
 * either of two versions with different buttons, any of them or none in
 * front, every version the voice could name (any card's either version, none
 * or an unknown one), every button id any version shows, an unknown one and
 * none, each unconfirmed and confirmed, from a window and from a phone. What the press should do is worked out from the typed tables
 * below, never from the code under test.
 */

type Version = { offerId: string; lifecycleId: string; actions: CardAction[] };

const RELEASE: Version[] = [
  {
    offerId: "offer-release-1",
    lifecycleId: "life-release-1",
    actions: [
      { id: "ship", label: "Ship it", default: true },
      { id: "hold", label: "Hold the release" },
      { id: "allow", label: "Allow for this task" },
    ],
  },
  {
    offerId: "offer-release-2",
    lifecycleId: "life-release-1",
    actions: [
      { id: "ship", label: "Ship it", default: true },
      { id: "later", label: "Ask me Monday", until: { kind: "date", at: Date.UTC(2027, 0, 4) } },
      { id: "approve", label: "Approve the plan" },
    ],
  },
];

const MERGE: Version[] = [
  {
    offerId: "offer-merge-1",
    lifecycleId: "life-merge-1",
    actions: [
      { id: "merge", label: "Merge", default: true, effect: { kind: "merge", after: "close" } },
      { id: "careful", label: "Review carefully", care: "reviewed" },
      { id: "settings", label: "Open Settings", effect: { kind: "open", target: "settings" } },
      {
        id: "secret",
        label: "Allow once",
        effect: { kind: "host", op: "secrets-decision", arg: "pass-merge" },
      },
      { id: "wait", label: "Not now" },
    ],
  },
  {
    offerId: "offer-merge-2",
    lifecycleId: "life-merge-2",
    actions: [
      {
        id: "anyway",
        label: "Merge anyway",
        passes: "checks",
        effect: { kind: "merge", after: "close" },
      },
      { id: "critique", label: "Critique the plan", critique: true },
      { id: "send", label: "Send the draft", sendDraft: "draft-1" },
      { id: "browser", label: "Open browser", effect: { kind: "open", target: "browser" } },
      { id: "wait", label: "Not now" },
    ],
  },
];

/** A card a live validation request waits on: every button on it answers that request. */
const CHECK: Version[] = [
  {
    offerId: "offer-check-1",
    lifecycleId: "life-check-1",
    actions: [
      { id: "approve-check", label: "Approve the check", default: true },
      { id: "keep-held", label: "Keep it held" },
    ],
  },
  {
    offerId: "offer-check-2",
    lifecycleId: "life-check-1",
    actions: [
      { id: "approve-check", label: "Approve the check", default: true },
      { id: "wait", label: "Not now" },
    ],
  },
];

type CardId = "card-release" | "card-merge" | "card-check";
const VERSIONS: Record<CardId, Version[]> = {
  "card-release": RELEASE,
  "card-merge": MERGE,
  "card-check": CHECK,
};

/**
 * The buttons that pass for a voice press, typed from the actions above and
 * the plan's held set: the merge card is a step only the captain can do, so
 * its Decline is held, and the check card waits on a validation request, so
 * none of its buttons pass. Passes, critique and a draft-bound send are held
 * by the code too, beyond the plan's list.
 */
const PRESSABLE: Record<string, readonly string[]> = {
  "offer-release-1": ["ship", "hold", "app-decline"],
  "offer-release-2": ["ship", "approve", "app-decline"],
  "offer-merge-1": ["wait"],
  "offer-merge-2": ["wait"],
  "offer-check-1": [],
  "offer-check-2": [],
};

/**
 * The buttons a voice press only arms until the call confirms the captain's
 * yes: every held button of each version above that is not click-only.
 */
const ARMABLE: Record<string, readonly string[]> = {
  "offer-release-1": ["allow"],
  "offer-release-2": ["later"],
  "offer-merge-1": ["merge", "careful", "secret", "app-decline"],
  "offer-merge-2": ["anyway", "critique", "send", "browser", "app-decline"],
  "offer-check-1": ["approve-check", "keep-held", "app-decline"],
  "offer-check-2": ["approve-check", "wait", "app-decline"],
};

/**
 * The held buttons a phone's tap leaves to the computer, so its call's voice
 * never presses them: the task's browser hand-off and the Secrets decision.
 */
const ON_THE_COMPUTER: readonly string[] = ["browser", "secret"];

/** The release card's task keeps a marked yes on Allow; the merge card's task waits on a step only the captain can do; the check card's on a validation request. */
const DELIVERIES: Record<CardId, TaskRecord["delivery"]> = {
  "card-release": {
    allowanceOffers: [
      { card: "card-release", offer: "offer-release-1", action: "allow", covers: "github write" },
    ],
  } as unknown as TaskRecord["delivery"],
  "card-merge": {
    captainAction: {
      requirements: [],
      generation: 1,
      state: "ready",
      cardId: "card-merge",
      presentedGeneration: 1,
      activatedAt: 1000,
    },
  } as unknown as TaskRecord["delivery"],
  "card-check": {
    liveValidation: {
      permissions: [
        {
          state: "requested",
          decision: { card: "card-check", offer: "offer-check-2", action: "approve-check" },
        },
      ],
    },
  } as unknown as TaskRecord["delivery"],
};

function cardAt(id: CardId, version: Version): Card {
  return cardSchema.parse({
    id,
    taskId: `task-${id}`,
    title: id,
    body: "<p>The change is ready.</p>",
    author: "crewmate",
    meta: "Release",
    priority: 1,
    status: "ready",
    createdAt: 1000,
    offerId: version.offerId,
    lifecycleId: version.lifecycleId,
    // The stage adds the app's Decline to a decision that has no way to say no.
    actions: [...version.actions, { id: "app-decline", label: "Decline", declines: true }],
  });
}

const EMPTY_DRAFT = (cardId: string): CardDraft => ({
  cardId,
  revision: 0,
  answers: [],
  words: "",
  notes: [],
});

describe("formal verification: a voice press runs only on the card in front at its version", () => {
  it("presses exactly when the card is in front, at the version read, on a shown button not held for the click or held and confirmed", () => {
    const fronts = [undefined, "card-release", "card-merge", "card-check"] as const;
    const named = [
      ...[...RELEASE, ...MERGE, ...CHECK].map(
        (version) => `${version.offerId}/${version.lifecycleId}`,
      ),
      "",
      "offer-other/life-other",
    ];
    const buttons = [
      ...new Set([...RELEASE, ...MERGE, ...CHECK].flatMap((v) => v.actions.map((a) => a.id))),
      "app-decline",
      "note-done",
      "",
    ];
    let cases = 0;
    let presses = 0;
    let arms = 0;
    for (const front of fronts)
      for (const releaseAt of [0, 1])
        for (const mergeAt of [0, 1])
          for (const checkAt of [0, 1])
            for (const version of named)
              for (const button of buttons)
                for (const confirmed of [false, true])
                  for (const fromPhone of [false, true]) {
                    cases += 1;
                    const shown: Record<CardId, Card> = {
                      "card-release": cardAt(
                        "card-release",
                        VERSIONS["card-release"][releaseAt] as Version,
                      ),
                      "card-merge": cardAt(
                        "card-merge",
                        VERSIONS["card-merge"][mergeAt] as Version,
                      ),
                      "card-check": cardAt(
                        "card-check",
                        VERSIONS["card-check"][checkAt] as Version,
                      ),
                    };
                    const pressed: { cardId: string; actionId: string; offerId?: string }[] = [];
                    const host: VoiceCardHost = {
                      card: (id) => shown[id as CardId],
                      draft: EMPTY_DRAFT,
                      changeDraft: () => ({ refused: "closed" }),
                      holds: (card) => cardClickHolds(DELIVERIES[card.id as CardId], card),
                      press: (cardId, actionId, _answers, submission) => {
                        pressed.push({
                          cardId,
                          actionId,
                          ...(submission.offerId ? { offerId: submission.offerId } : {}),
                        });
                        return {};
                      },
                      pressNote: (cardId, _answers, submission) => {
                        pressed.push({
                          cardId,
                          actionId: "note-done",
                          ...(submission.offerId ? { offerId: submission.offerId } : {}),
                        });
                        return {};
                      },
                      reply: () => ({}),
                    };
                    const result = voiceCardAct(
                      host,
                      front,
                      "card.press",
                      { button, version },
                      confirmed,
                      fromPhone,
                    );
                    const card = front ? shown[front] : undefined;
                    const reached =
                      card !== undefined && version === `${card.offerId}/${card.lifecycleId}`;
                    const plain =
                      reached && (PRESSABLE[card?.offerId ?? ""] ?? []).includes(button);
                    const held =
                      reached &&
                      (ARMABLE[card?.offerId ?? ""] ?? []).includes(button) &&
                      !(fromPhone && ON_THE_COMPUTER.includes(button));
                    const expected = plain || (held && confirmed);
                    const where = `front ${front} release v${releaseAt + 1} merge v${mergeAt + 1} check v${checkAt + 1} version "${version}" button "${button}" confirmed ${confirmed} phone ${fromPhone}`;
                    if (expected) {
                      presses += 1;
                      expect(pressed, where).toEqual([
                        { cardId: front, actionId: button, offerId: card?.offerId },
                      ]);
                      expect("pressed" in result, where).toBe(true);
                    } else if (held) {
                      arms += 1;
                      expect(pressed, where).toEqual([]);
                      expect(result, where).toEqual({
                        armed: {
                          button,
                          label: card?.actions.find((action) => action.id === button)?.label,
                        },
                      });
                    } else {
                      expect(pressed, where).toEqual([]);
                      expect("refused" in result, where).toBe(true);
                    }
                  }
    // Every case of the bound ran, and both outcomes were reached.
    expect(cases).toBe(4 * 2 * 2 * 2 * named.length * buttons.length * 2 * 2);
    expect(presses).toBeGreaterThan(0);
    expect(arms).toBeGreaterThan(0);
    expect(presses).toBeLessThan(cases);
  });
});
