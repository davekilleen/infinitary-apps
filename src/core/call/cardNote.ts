import type { CardDraft } from "@shared/cardDrafts";
import { NOTE_DONE_ACTION_ID } from "@shared/cardLeave";
import { questionForms } from "@shared/cardQuestions";
import type { Card } from "@shared/cards";
import { cardWords } from "@shared/cardWords";
import { cutAtSentenceOrWord } from "@shared/textCut";
import { type CardNoteButton, type CardNoteQuestion, cardNoteText } from "../prompts/liveVoiceCall";

/**
 * The longest card note the voice is given, in characters. Only the card's
 * words are shortened to it: the title, every button and every question
 * always go whole.
 */
export const CARD_NOTE_CHARS = 1_200;

/**
 * A card's version as the voice reads and names it back on a press, the
 * form `infinitary-axi card show` prints: the offer and the opening it was
 * read at, so the home presses only the card version the voice was told.
 */
export function cardVersionOf(card: Pick<Card, "offerId" | "lifecycleId">): string | undefined {
  if (!card.offerId && !card.lifecycleId) return undefined;
  return `${card.offerId ?? ""}/${card.lifecycleId ?? ""}`;
}

/**
 * The buttons a call's voice may name on a card: the card's own, Decline
 * included where the stage adds it, or a note's one button (Got it, or Done
 * on a saved answer) under the id its press is recorded under.
 */
export function cardButtonsOf(card: Card): { id: string; label: string; recommended: boolean }[] {
  if (card.actions.length > 0)
    return card.actions.map((action) => ({
      id: action.id,
      label: action.label,
      recommended: action.default === true,
    }));
  return card.noteDone
    ? [{ id: NOTE_DONE_ACTION_ID, label: card.noteDone.label, recommended: false }]
    : [];
}

/** What the voice is told about the card beside its words: its buttons, its questions with their picks, and its reply field. */
type NoteParts = {
  buttons: CardNoteButton[];
  questions: CardNoteQuestion[];
  reply?: string;
};

function partsOf(
  card: Card,
  draft: CardDraft | undefined,
  held: (actionId: string) => "yes" | "click" | undefined,
): NoteParts {
  const answers = new Map((draft?.answers ?? []).map((answer) => [answer.name, answer]));
  const questions = questionForms(card.body).map((question): CardNoteQuestion => {
    // The draft keeps only the captain's own changes; an untouched question holds what the card opens with, as the window shows it.
    const answer = answers.get(question.name);
    const opening = question.opening.map((option) => option.value);
    return {
      ...question,
      ...(answer ? { picked: answer.values } : opening.length > 0 ? { picked: opening } : {}),
      ...(answer?.written ? { written: answer.written } : {}),
    };
  });
  return {
    buttons: cardButtonsOf(card).map((button) => {
      const hold = held(button.id);
      return { ...button, ...(hold ? { held: hold } : {}) };
    }),
    questions,
    ...(draft?.words.trim() ? { reply: draft.words } : {}),
  };
}

/**
 * The card in front as the voice reads it: its title, version, words,
 * buttons and questions (docs/live-voice.md, "The card in front").
 */
export function cardNote(
  card: Card,
  draft?: CardDraft,
  held: (actionId: string) => "yes" | "click" | undefined = () => undefined,
): string {
  return cardNoteOf(card, draft, held).text;
}

/**
 * The note the voice reads, and how long it was before `CARD_NOTE_CHARS` cut
 * it. A note longer than that keeps only the words' start, ending at a
 * sentence or a word, and says the card goes on, so the voice never ends on
 * half a word and always knows what the person can press and answer.
 */
export function cardNoteOf(
  card: Card,
  draft?: CardDraft,
  held: (actionId: string) => "yes" | "click" | undefined = () => undefined,
): { text: string; chars: number } {
  const title = card.title;
  const version = cardVersionOf(card);
  const parts = partsOf(card, draft, held);
  // One line per line break, so a cut can end where a heading, list item or row does.
  const lines = cardWords(card.body)
    .replace(/\s*\n\s*/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .trim();
  const note = (words: string, goesOn?: true) =>
    cardNoteText({
      title,
      ...(version ? { version } : {}),
      words,
      ...parts,
      ...(goesOn ? { goesOn } : {}),
    });
  const whole = note(lines.replace(/\n/g, " "));
  // A card with no words has nothing to shorten or go on with, however long its title, buttons and questions.
  if (whole.length <= CARD_NOTE_CHARS || !lines) return { text: whole, chars: whole.length };
  // The space between the kept words and the line saying the card goes on.
  const room = CARD_NOTE_CHARS - note("", true).length - 1;
  const words = cutAtSentenceOrWord(lines, Math.max(0, room)).replace(/\n/g, " ");
  return { text: note(words, true), chars: whole.length };
}
