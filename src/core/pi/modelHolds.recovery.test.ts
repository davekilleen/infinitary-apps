import { describe, expect, it, vi } from "vitest";
import { type ModelHold, ModelHoldBook } from "./modelHolds";

// Reported in issues 991 and 1552: a hold on one model outlived the allowance
// it was for, because only usage credits or its original reset ended it. It
// ends once that model's own allowance shows more room than at the refusal,
// or a later turn on it is served; a reading or a turn that only trails the
// refusal never ends it.
const ACCOUNT = "acct_claude";
const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-6";
const MINUTE = 60_000;
const REFUSED = Date.parse("2026-12-20T14:06:00Z");
const RESET = Date.parse("2026-12-27T10:00:00Z");

function book() {
  const row: { modelHolds?: Record<string, ModelHold> } = {};
  const clock = { now: REFUSED };
  const holds = new ModelHoldBook({
    row: (accountId) => (accountId === ACCOUNT ? row : undefined),
    save: () => {},
    changed: () => {},
    now: () => clock.now,
  });
  return {
    refuse: (modelLeft?: number) =>
      holds.hold(ACCOUNT, FABLE, {
        resetsAt: RESET,
        creditsLeft: 0,
        ...(modelLeft !== undefined ? { modelLeft } : {}),
      }),
    /** A reading of one model's own weekly that lands `minutes` after the first refusal. */
    read: (minutes: number, percent: number, of = FABLE, startedAfterMinutes = minutes) => {
      clock.now = REFUSED + minutes * MINUTE;
      holds.noteModelRoom(
        ACCOUNT,
        (model) => (model === of ? percent : undefined),
        REFUSED + startedAfterMinutes * MINUTE,
      );
    },
    readCredits: (startedAfterMinutes: number, left: number) =>
      holds.noteCreditsLeft(ACCOUNT, left, REFUSED + startedAfterMinutes * MINUTE),
    serve: (startedAfterMinutes: number, model = FABLE) =>
      holds.noteServed(ACCOUNT, model, REFUSED + startedAfterMinutes * MINUTE),
    at: (minutes: number) => {
      clock.now = REFUSED + minutes * MINUTE;
    },
    held: () => holds.held(ACCOUNT, FABLE) !== undefined,
    hold: () => holds.held(ACCOUNT, FABLE),
  };
}

describe("a hold on one model, by that model's own readings", () => {
  it("outlasts readings that catch up with the refusal, and ends on the first one above them", () => {
    const at = book();
    at.refuse(5);
    for (const [minutes, percent] of [
      [1, 5],
      [6, 3],
      [11, 0],
      [600, 0],
    ] as const) {
      at.read(minutes, percent);
      expect(at.held()).toBe(true);
    }
    at.read(605, 1);
    expect(at.held()).toBe(false);
  });

  it("ignores another model's room", () => {
    const at = book();
    at.refuse(0);
    at.read(600, 90, OPUS);
    expect(at.held()).toBe(true);
  });

  it("is not ended by a reading already in flight at the latest refusal", () => {
    const at = book();
    at.refuse(0);
    at.at(10);
    at.refuse(0);
    at.read(11, 79, FABLE, 9);
    expect(at.readCredits(9, 40)).toBe(false);
    expect(at.held()).toBe(true);
    at.read(12, 1);
    expect(at.held()).toBe(false);
  });

  it("does not hold a model at what a reading from before the refusal showed", () => {
    const at = book();
    at.refuse();
    at.read(1, 79, FABLE, -1);
    at.read(600, 60);
    expect(at.held()).toBe(false);
  });

  // A hold an older build saved kept no reading of the model.
  it("ends on any room when it kept no reading, once the refusal is well past", () => {
    const at = book();
    at.refuse();
    at.read(600, 93);
    expect(at.held()).toBe(false);
  });

  it("takes a reading moments after the refusal as what it is held at when it kept none", () => {
    const at = book();
    at.refuse();
    at.read(1, 4);
    at.read(600, 4);
    expect(at.held()).toBe(true);
    at.read(605, 79);
    expect(at.held()).toBe(false);
  });

  it("resists repeated small rises after a false early release, while a real reset or served turn still ends it", () => {
    const at = book();
    at.refuse(0);
    // First small rise releases early; an in-flight turn from before the refusal
    // finishing right after it must not clear the false-release guard.
    at.read(5, 1);
    expect(at.held()).toBe(false);
    at.serve(-1);
    at.at(6);
    at.refuse(1);
    expect(at.hold()?.since).toBe(REFUSED + 6 * MINUTE);

    // Further small rises keep the hold instead of flapping every 5 minutes.
    for (const [minutes, percent] of [
      [11, 2],
      [16, 4],
      [21, 9],
      [26, 10],
    ] as const) {
      at.read(minutes, percent);
      expect(at.held()).toBe(true);
    }

    // A real early reset still ends the hold on the next reading.
    at.read(31, 79);
    expect(at.held()).toBe(false);

    // A full reset to 100% still clears even when held near 100% after a false release.
    const nearFull = book();
    nearFull.refuse(94);
    nearFull.read(5, 95);
    expect(nearFull.held()).toBe(false);
    nearFull.at(6);
    nearFull.refuse(95);
    nearFull.read(11, 99);
    expect(nearFull.held()).toBe(true);
    nearFull.read(16, 100);
    expect(nearFull.held()).toBe(false);

    // A served turn begun after a false-release refusal still ends it immediately.
    const second = book();
    second.refuse(0);
    second.read(5, 1);
    second.at(6);
    second.refuse(1);
    second.serve(7);
    expect(second.held()).toBe(false);
  });
});

it("saves a named group hold only when a repeat report learns a spent limit or reset", () => {
  const row: { modelHolds?: Record<string, ModelHold> } = {};
  const save = vi.fn();
  let now = REFUSED;
  const holds = new ModelHoldBook({ row: () => row, save, changed: () => {}, now: () => now });
  const account = "acct_antigravity";
  const model = "gemini-4-hydrogen";
  const limit = "Gemini Models";
  const first = { limit, resetsAt: RESET, spent: ["gemini-5h"] };
  holds.hold(account, model, first);
  now += MINUTE;
  holds.hold(account, model, first);
  expect(save).toHaveBeenCalledTimes(1);

  const expanded = { ...first, spent: ["gemini-weekly", "gemini-5h"] };
  holds.hold(account, model, expanded);
  holds.hold(account, model, expanded);
  expect(save).toHaveBeenCalledTimes(2);

  holds.hold(account, model, { ...expanded, resetsAt: RESET + MINUTE });
  expect(save).toHaveBeenCalledTimes(3);
});

describe("a hold on one model, by a turn served on it", () => {
  it("ends on a turn begun after the refusal, not on one already running then or on another model", () => {
    const at = book();
    at.refuse(0);
    at.serve(-1);
    at.serve(5, OPUS);
    expect(at.held()).toBe(true);
    at.serve(5);
    expect(at.held()).toBe(false);
  });

  it("counts from the latest refusal", () => {
    const at = book();
    at.refuse(0);
    at.at(10);
    at.refuse(0);
    at.serve(5);
    expect(at.held()).toBe(true);
    at.serve(11);
    expect(at.held()).toBe(false);
  });
});
