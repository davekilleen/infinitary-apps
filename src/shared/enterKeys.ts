/**
 * What an Enter does in a message field: the composer's own table (design skill
 * `components/voice/VoiceInput.prompt.md`, "Keys"; `docs/composer.md`), which a card's reply field and the note box on
 * a shared card's page (`src/share-page/`, docs/card-links.md "Notes") both read, so the two answer Enter alike. Pure
 * and free of imports, so the page bundles it without the app's keyboard commands.
 */

/** What an Enter keydown does. `ignore` still swallows the key: no send, no line. */
export type EnterAction = "send" | "newline" | "ignore";

export type EnterKeys = {
  shift: boolean;
  alt: boolean;
  meta: boolean;
  ctrl: boolean;
  /** The Enter confirms an input-method candidate (`isComposing` or keyCode 229). */
  composing: boolean;
  /** The caret sits inside an open ``` code block (`isInsideOpenFence`). */
  inFence: boolean;
  recording: boolean;
  /** The platform repeats a held Enter. */
  repeat?: boolean;
};

/**
 * Enter sends; Shift or Option adds a line; Cmd or Ctrl always sends; inside
 * an open code block Enter adds a line. An input method's Enter and an Enter
 * while recording do nothing at all - in particular, never a line (the
 * Korean 2-Set trap, where a guard that only skips the send lets the
 * textarea insert one).
 *
 * A held Enter sends once: its repeats send nothing, so an Enter held on a
 * card's button that closes the card never sends the main message focus
 * goes back to (docs/keyboard.md, "Cards and frames"). A held Shift+Enter
 * still adds a line per repeat, as any held key types.
 *
 * Option cannot say which side is held on an Enter keydown, and need not:
 * the chosen dictation key starts a recording, and Enter while recording is
 * `ignore`, so an Option+Enter that gets here is either side when not recording, and a line is harmless in both.
 */
export function enterAction(keys: EnterKeys): EnterAction {
  if (keys.composing || keys.recording) return "ignore";
  const send = keys.repeat ? "ignore" : "send";
  if (keys.meta || keys.ctrl) return send;
  if (keys.shift || keys.alt) return "newline";
  if (keys.inFence) return "newline";
  return send;
}

const FENCE_LINE = /^[ \t]*```/;

/**
 * Whether the caret is inside an unclosed ``` block: an odd number of lines
 * before the caret open with a fence (indentation allowed). The caret's own
 * line counts up to the caret, so Enter right after an opening fence adds a
 * line and Enter right after the closing one sends. `~~~` and a ``` in the
 * middle of a line are not fences here.
 */
export function isInsideOpenFence(text: string, caret: number): boolean {
  let fences = 0;
  for (const line of text.slice(0, Math.max(0, caret)).split("\n")) {
    if (FENCE_LINE.test(line)) fences++;
  }
  return fences % 2 === 1;
}
