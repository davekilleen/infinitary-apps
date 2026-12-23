import * as m from "./i18n/messages.generated.ts";
import { englishOf, type Said, said } from "./i18n/said.ts";
import { cutText } from "./textCut.ts";
import type { TimelineActor } from "./timeline.ts";

/**
 * The app's own words on a task's timeline readings. Each line is a fact
 * (docs/i18n.md, "Saved facts"): the home serves its English, which agents'
 * timeline reads keep, and carries the fact beside it on the reading, which
 * a window words in its own language (`wordedActivity`).
 */

/** A revised brief's plain reading. */
export const TIMELINE_BRIEF_REVISED_SAID: Said = said("timelineBriefRevised");
export const TIMELINE_BRIEF_REVISED = englishOf(TIMELINE_BRIEF_REVISED_SAID);

/** The recorded opening reason is not another lifecycle event on each metadata change. */
export function timelineConversationSaid(began: string, alreadyObserved = false): Said {
  if (alreadyObserved) return said("timelineConversationDetails");
  switch (began) {
    case "start":
      return said("timelineConversationStarted");
    case "resume":
      return said("timelineConversationResumed");
    case "move":
      return said("timelineConversationMoved");
    default:
      return said("timelineConversationRecorded");
  }
}

/**
 * One wording owner for the actor a retained source actually recorded, in
 * the process's language: the home serves it in English, and a window words
 * it again from the entry's typed actor.
 */
export function timelineActorWords(actor: TimelineActor | null): string {
  if (!actor) return m.timelineActorUnknown();
  switch (actor.kind) {
    case "captain":
      return m.timelineActorCaptain();
    case "firstmate":
      return m.timelineActorFirstmate();
    case "crewmate":
      return m.timelineActorCrewmate();
    case "supervisor":
    case "host":
      return m.timelineActorApp();
    case "frame":
      return m.timelineActorCardScript();
  }
}

/** The longest a summary reads; a longer first line ends in an ellipsis. */
const SUMMARY_CHARS = 200;

/**
 * An entry's summary from its words: their first line, cut to its length.
 * The window cuts a summary it words in its own language the same way.
 */
export function timelineSummaryLine(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > SUMMARY_CHARS ? `${cutText(line, SUMMARY_CHARS - 1).trimEnd()}…` : line;
}
