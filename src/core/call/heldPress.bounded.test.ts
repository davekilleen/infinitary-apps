import { type Card, cardSchema } from "@shared/cards";
import type { CallLive } from "@shared/liveVoice";
import { describe, expect, it } from "vitest";
import { Calls } from "./calls";
import type { VoiceCardHost } from "./voiceCardActs";
import type { VoiceEvents, VoiceSession } from "./voiceSession";

/**
 * Formal verification, bounded check (INF-15546, part voice-held-presses of
 * INF-15533's approved plan, with the captain's held-only answer on it). The
 * rule, from the plan: a call's voice presses a button held for the
 * captain's click only on a confirm that comes after its first press armed
 * it, after the voice said its read-back, and after the captain's words were
 * heard following that read-back, naming the same button while the same
 * version of the same card stays in front; another press, a different card
 * in front, a new version of the card or the call's end in between drops the
 * arm, and words from a turn the provider took at or before the read-back
 * never count as the captain's answer. On a voice that names no turns
 * (no `taken`), no press is held at all and the button stays the click,
 * the captain's answer on the review of INF-15546.
 *
 * Every order of up to five events from the alphabet below, on a voice
 * that names turns and on one that does not, runs on the real `Calls` and
 * the real `voiceCardAct` behind it, with the provider's session replaced
 * by one that hands the call its events directly. What each realtime
 * message becomes, through the quiet-call wrapper every desktop call runs
 * in, is in voiceHeldPress.test.ts. What should be pressed is worked out by
 * the small state machine `expectedOf`, written from the rule above, never
 * from the code under test.
 */

const EVENTS = [
  "arm", // the voice presses the held button
  "say", // the voice says words
  "take", // the provider takes a new captain turn
  "hear", // the captain's words, naming the newest taken turn (no turn when none was taken)
  "hearLoose", // the captain's words naming no turn
  "confirm", // the voice confirms the held button at the version in front
  "confirmOther", // the voice confirms another held button
  "plain", // the voice presses a button that runs at once
  "front", // the window puts the other card in front, or this one back
  "revise", // the card in front gets a new version
  "end", // the call ends
] as const;
type Event = (typeof EVENTS)[number];

const BOUND = 5;

const cardAt = (version: number): Card =>
  cardSchema.parse({
    id: "card-footer",
    title: "Merge the footer fix?",
    body: "<p>The footer no longer overlaps the last card.</p>",
    author: "firstmate",
    meta: "Footer",
    priority: 1,
    status: "ready",
    createdAt: 1000,
    offerId: `offer-${version}`,
    lifecycleId: "life-footer",
    actions: [
      { id: "wait", label: "Not now", default: true },
      { id: "monday", label: "Ask me Monday", until: { kind: "date", at: Date.UTC(2027, 0, 4) } },
      { id: "careful", label: "Review carefully", care: "reviewed" },
    ],
  });

const OTHER = cardSchema.parse({
  id: "card-other",
  title: "Pick the release day",
  body: "<p>The release is ready.</p>",
  author: "firstmate",
  meta: "Release",
  priority: 1,
  status: "ready",
  createdAt: 2000,
  offerId: "offer-other",
  lifecycleId: "life-other",
  actions: [{ id: "ship", label: "Ship it", default: true }],
});

/** What the rule says each order presses, and whether a held press waits after each event. */
function expectedOf(
  order: readonly Event[],
  namesTurns: boolean,
): { held: number; plain: number; armed: boolean[] } {
  let ended = false;
  let footerInFront = true;
  let arm: { readBackAt?: number; heard: boolean } | undefined;
  // The step at which each captain's turn was taken.
  const turns: number[] = [];
  let held = 0;
  let plain = 0;
  const armed: boolean[] = [];
  for (const [step, event] of order.entries()) {
    if (!ended) {
      if (event === "arm") {
        // A voice that names no turns leaves the held button to the click.
        arm = footerInFront && namesTurns ? { heard: false } : undefined;
      } else if (event === "say") {
        if (arm && arm.readBackAt === undefined) arm.readBackAt = step;
      } else if (event === "take") {
        turns.push(step);
      } else if (event === "hear" || event === "hearLoose") {
        const turnAt = event === "hear" ? turns.at(-1) : undefined;
        if (arm?.readBackAt !== undefined && (turnAt === undefined || turnAt > arm.readBackAt))
          arm.heard = true;
      } else if (event === "confirm") {
        if (arm?.readBackAt !== undefined && arm.heard && footerInFront) held += 1;
        arm = undefined;
      } else if (event === "confirmOther") {
        arm = undefined;
      } else if (event === "plain") {
        if (footerInFront) plain += 1;
        arm = undefined;
      } else if (event === "front") {
        footerInFront = !footerInFront;
        arm = undefined;
      } else if (event === "revise") {
        arm = undefined;
      } else {
        ended = true;
        arm = undefined;
      }
    }
    armed.push(arm !== undefined);
  }
  return { held, plain, armed };
}

async function run(order: readonly Event[], namesTurns: boolean) {
  let version = 1;
  const cards = new Map<string, Card>([
    ["card-footer", cardAt(version)],
    [OTHER.id, OTHER],
  ]);
  const pressed: string[] = [];
  const host: VoiceCardHost = {
    card: (id) => cards.get(id),
    draft: (cardId) => ({ cardId, revision: 0, answers: [], words: "", notes: [] }),
    changeDraft: () => ({ refused: "closed" }),
    holds: () => ({
      allowanceActions: [],
      validationDecision: false,
      stepCard: false,
      skippingReviews: [],
    }),
    press: (_cardId, actionId) => {
      pressed.push(actionId);
      return {};
    },
    pressNote: () => ({}),
    reply: () => ({}),
  };
  let events: VoiceEvents | undefined;
  const session: VoiceSession = {
    sendAudio: () => {},
    setCard: () => {},
    sendResult: () => {},
    tellEarlier: () => {},
    close: () => {},
  };
  const calls = new Calls({
    voices: {
      open: async (_setup, given) => {
        events = given;
        return {
          session,
          model: { provider: "stand-in", id: "voice" },
          ...(namesTurns ? { namesTurns: true as const } : {}),
        };
      },
    },
    firstMate: { converse: async () => {}, spokenOnCall: () => {} },
    card: (id) => cards.get(id),
    cardActs: host,
    onEvent: () => () => {},
    recordUsage: () => {},
    moveWaitMs: 60_000,
  });
  const lit: (string | null)[] = [];
  const started = await calls.start(
    { cardId: "card-footer" },
    {
      hear: (live: CallLive) => {
        if (live.kind === "armed") lit.push(live.cardId);
        // The window puts the light out with the rest of the call when it ends.
        if (live.kind === "state" && live.state === "ended") lit.push(null);
      },
      onGone: () => {},
      moves: true,
      held: true,
    },
  );
  if (!started.started || !events) throw new Error("the call did not start");
  const voice = events;
  let front = "card-footer";
  let turn = 0;
  let presses = 0;
  const armedAfter: boolean[] = [];
  const at = () => `offer-${version}/life-footer`;
  for (const event of order) {
    const id = `press-${++presses}`;
    if (event === "arm") voice.press?.({ id, move: "card.press", button: "monday", version: at() });
    else if (event === "say") voice.said("Put it off until Monday, are you sure?");
    else if (event === "take") voice.taken?.(`turn-${++turn}`);
    else if (event === "hear") voice.heard("Yes.", turn > 0 ? `turn-${turn}` : undefined);
    else if (event === "hearLoose") voice.heard("Yes.");
    else if (event === "confirm")
      voice.press?.({ id, move: "card.confirm", button: "monday", version: at() });
    else if (event === "confirmOther")
      voice.press?.({ id, move: "card.confirm", button: "careful", version: at() });
    else if (event === "plain")
      voice.press?.({ id, move: "card.press", button: "wait", version: at() });
    else if (event === "front") {
      front = front === "card-footer" ? OTHER.id : "card-footer";
      calls.card(started.callId, front);
    } else if (event === "revise") {
      version += 1;
      cards.set("card-footer", cardAt(version));
      calls.cardsChanged();
    } else calls.end(started.callId);
    armedAfter.push(lit.at(-1) === "card-footer");
  }
  calls.end(started.callId);
  return {
    held: pressed.filter((one) => one === "monday").length,
    plain: pressed.filter((one) => one === "wait").length,
    other: pressed.filter((one) => one !== "monday" && one !== "wait").length,
    armed: armedAfter,
  };
}

function* orders(length: number): Generator<Event[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const shorter of orders(length - 1)) for (const event of EVENTS) yield [...shorter, event];
}

describe("formal verification: a held press runs only after its read-back and the captain's yes", () => {
  it(`presses exactly as the rule says in every order of up to ${BOUND} events`, async () => {
    let cases = 0;
    let heldPresses = 0;
    for (let length = 1; length <= BOUND; length += 1)
      for (const order of orders(length))
        for (const namesTurns of [true, false]) {
          cases += 1;
          const got = await run(order, namesTurns);
          const want = expectedOf(order, namesTurns);
          const where = `${order.join(" ")}${namesTurns ? "" : " (a voice naming no turns)"}`;
          if (got.held !== want.held || got.plain !== want.plain || got.other !== 0)
            expect({ held: got.held, plain: got.plain, other: got.other }, where).toEqual({
              held: want.held,
              plain: want.plain,
              other: 0,
            });
          if (got.armed.join() !== want.armed.join()) expect(got.armed, where).toEqual(want.armed);
          if (want.held > 0) heldPresses += 1;
        }
    // Every order of the bound ran, and both outcomes were reached.
    let total = 0;
    for (let length = 1; length <= BOUND; length += 1) total += 2 * EVENTS.length ** length;
    expect(cases).toBe(total);
    expect(heldPresses).toBeGreaterThan(0);
    expect(heldPresses).toBeLessThan(cases);
  }, 300_000);
});
