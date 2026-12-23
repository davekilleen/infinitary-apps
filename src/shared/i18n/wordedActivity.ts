import { wordedChangeSpan } from "../changeSpan.ts";
import type { TaskActivityLine, TaskDetail } from "../tasks.ts";
import type { TimelineReading } from "../timeline.ts";
import { timelineActorWords, timelineSummaryLine } from "../timelineWords.ts";
import { englishOf, wordedLine, wordSaid } from "./said.ts";

/**
 * A record's Activity with each line the app saved as a fact worded now, in
 * the process's language (docs/i18n.md, "Saved facts"), the timeline reading
 * of each such line's event with it, and each reading's own words of the
 * app's: who recorded it, its summary (`summarySaid`), the opening of its
 * text (`textSaid`) and an offer's choices closing it (`choicesSaid`); a
 * panel reads the words.
 */
export function wordedActivity(detail: TaskDetail): TaskDetail {
  const lines = wordedLines(detail);
  if (!lines.timeline) return lines;
  return { ...lines, timeline: lines.timeline.map(wordedReading) };
}

/**
 * A reading in the process's language: who recorded it, from its entry's
 * typed actor; its summary, from the fact it was worded from, cut to one line
 * as the home cuts it; and a text that opens with `textSaid`'s English, such
 * as a card's ending, with that opening worded and the rest, such as the
 * card's author's note, kept as written; and each choice line closing an
 * offer's text whose fact (`choicesSaid`) has that line's English. A text
 * that does not open with that English, as from a home whose catalog words
 * it otherwise, stays as it is; so do a choice line that is not its fact's
 * English and a summary whose fact this catalog cannot word. The entry agents
 * read keeps its English; only this reading changes.
 */
function wordedReading({
  summarySaid,
  textSaid,
  choicesSaid,
  ...reading
}: TimelineReading): TimelineReading {
  const summary = summarySaid && wordSaid(summarySaid);
  return {
    ...reading,
    entry:
      summary === undefined
        ? reading.entry
        : { ...reading.entry, summary: timelineSummaryLine(summary) },
    actorLabel: timelineActorWords(reading.entry.actor),
    text: wordedChoices(wordedText(reading.text, textSaid), choicesSaid),
  };
}

function wordedChoices(text: string | null, said: TimelineReading["choicesSaid"]): string | null {
  if (!said?.length || text === null) return text;
  const lines = text.split("\n");
  const from = lines.length - said.length;
  if (from < 0) return text;
  for (const [at, fact] of said.entries()) {
    const line = lines[from + at];
    if (fact && line !== undefined && englishOf(fact) === line)
      lines[from + at] = wordedLine({ text: line, said: fact });
  }
  return lines.join("\n");
}

function wordedText(text: string | null, said: TimelineReading["textSaid"]): string | null {
  if (!said || text === null) return text;
  const english = englishOf(said);
  if (!english || !text.startsWith(english)) return text;
  return wordedLine({ text: english, said }) + text.slice(english.length);
}

function wordedLines(detail: TaskDetail): TaskDetail {
  // Each worded line's English, by its event, so the timeline reading the
  // record draws for that event shows the same words (`entry.summary`).
  const english = new Map<number, { from: string; to: string }>();
  const worded = <L extends TaskActivityLine>({ said, change, ...line }: L) => {
    if (!said) return { ...line, ...(change ? { change } : {}) } as L;
    const text = wordedLine({ text: line.text, said });
    english.set(line.id, { from: line.text, to: text });
    const moved = change && wordedChangeSpan(line.text, text, change);
    return { ...line, text, ...(moved ? { change: moved } : {}) } as L;
  };
  if (!detail.activityLog.some((row) => row.said || row.folded?.some((line) => line.said)))
    return detail;
  const activityLog = detail.activityLog.map((row) => ({
    ...worded(row),
    ...(row.folded ? { folded: row.folded.map(worded) } : {}),
  }));
  const said = (reading: NonNullable<TaskDetail["timeline"]>[number]) => {
    const { ref } = reading.entry.content;
    const ids = [
      ...(ref.source === "task-event" ? [`task-event:${ref.eventId}`] : []),
      ...reading.entry.aliases,
    ];
    for (const id of ids) {
      const line = /^task-event:\d+$/.test(id) && english.get(Number(id.slice(11)));
      if (line) return line;
    }
    return undefined;
  };
  const timeline = detail.timeline?.map((reading) => {
    const line = said(reading);
    if (!line) return reading;
    const swap = (text: string) => (text === line.from ? line.to : text);
    return {
      ...reading,
      entry: { ...reading.entry, summary: swap(reading.entry.summary) },
      text: reading.text === null ? null : swap(reading.text),
    };
  });
  return { ...detail, activityLog, ...(timeline ? { timeline } : {}) };
}

/**
 * A record's Cards row with each closed card's ending worded now, in the
 * process's language, from the fact the home saved beside its English
 * (`endingSaid`), as the past card's own line words it; the record's frame
 * shows the words it is given.
 */
export function wordedCardEndings(detail: TaskDetail): TaskDetail {
  if (!detail.cards.some((card) => card.endingSaid)) return detail;
  const cards = detail.cards.map(({ endingSaid, ...card }) =>
    endingSaid && card.ending !== undefined
      ? { ...card, ending: wordedLine({ text: card.ending, said: endingSaid }) }
      : card,
  );
  return { ...detail, cards };
}
