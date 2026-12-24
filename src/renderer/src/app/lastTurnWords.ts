import { formatTime } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import type { LastRound } from "@shared/lastTurn";

/**
 * Words for reading a conversation round (docs/composer.md "The last turn"
 * and "The conversation"), in a plain module its journey can load.
 */
export const OPEN_QUOTE = "“";
export const CLOSE_QUOTE = "”";

/**
 * The conversation's heading, worded as the module loads (English, before
 * any language is set) for a spec; the card reads `conversationHeading`
 * when it is shown.
 */
export const CONVERSATION_HEADING = m.shellConversationHeading();

export const conversationHeading = (): string => m.shellConversationHeading();

/** A message that was only pictures, in place of its words; worded as `CONVERSATION_HEADING` is. */
export const PICTURE_ONLY_WORDS = m.shellLastTurnPictureOnly();

const clock = (at: number) => formatTime(at, { hour: "numeric", minute: "2-digit" });

/**
 * The first mate's line while it works and has not replied: what a message
 * sent mid-turn waits behind, when it was then taken up, else Working…, which
 * is also all a message taken back says: it no longer waits for anything.
 */
export function workingWords(round: Pick<LastRound, "takeUp" | "takenBack">): string {
  const { takeUp } = round;
  if (!takeUp || round.takenBack) return m.shellLastTurnWorking();
  if (takeUp.state === "taken") return m.shellLastTurnTakenUp({ time: clock(takeUp.at) });
  const time = clock(takeUp.since);
  switch (takeUp.behind) {
    case "message":
      return m.shellLastTurnWaitingMessage({ time });
    case "choice":
      return m.shellLastTurnWaitingChoice({ time });
    case "automation":
      return m.shellLastTurnWaitingAutomation({ time });
    case "updates":
      return m.shellLastTurnWaitingUpdates({ time });
  }
}

export const quoted = (words: string) => `${OPEN_QUOTE}${words}${CLOSE_QUOTE}`;
