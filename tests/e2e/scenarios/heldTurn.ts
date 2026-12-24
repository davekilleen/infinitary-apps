import { MOCK_FM_DONE_TEXT, type Scenario } from "../mockProvider";

/**
 * A captain turn carrying HELD_TURN_ASK is answered only once
 * MOCK_HELD_TURN_MS has passed, the way a long first mate turn keeps a
 * message sent meanwhile waiting (docs/composer.md "The last turn"). The
 * message that waited, DELAYED_ASK, is answered as slowly, so the time it was
 * taken up stands on screen before its reply.
 */
export const HELD_TURN_ASK = "Go through every open pull request";
export const DELAYED_ASK = "Can you check the server load?";
export const MOCK_HELD_TURN_MS = 5_000;

export const heldTurn: Scenario =
  () =>
  ({ isFirstmate, wantsStream, latestUserTail, hasToolResults }) =>
    isFirstmate &&
    wantsStream &&
    !hasToolResults &&
    [HELD_TURN_ASK, DELAYED_ASK].some((ask) => latestUserTail.includes(ask))
      ? { text: MOCK_FM_DONE_TEXT, afterMs: MOCK_HELD_TURN_MS }
      : undefined;
