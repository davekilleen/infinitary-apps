/**
 * The composer's key model (design skill `components/voice/VoiceInput.prompt.md`,
 * "Keys"; `docs/composer.md`): every Enter, recall, and the shell keys. Pure,
 * so the whole table is tested without a page. Recall and the shell keys are
 * keyboard commands (`src/shared/keyboard.ts`), so their keys come from there.
 * The Enter table lives in `src/shared/enterKeys.ts`, where a shared card's
 * page reads it without the keyboard commands.
 */

import {
  type Bindings,
  type CommandId,
  chordMatches,
  commandFor,
  DEFAULT_BINDINGS,
  type KeyContext,
  type KeyPress,
} from "@shared/keyboard";
import type { KeySystem } from "@shared/platform";

export {
  type EnterAction,
  type EnterKeys,
  enterAction,
  isInsideOpenFence,
} from "@shared/enterKeys";

/**
 * A shell's editing key the field takes for itself: by default Ctrl+U,
 * Ctrl+K and Ctrl+W remove text into the kill buffer, and Ctrl+Y types it
 * back. Chromium has no Ctrl+U or Ctrl+W, and its Ctrl+Y brings back
 * nothing, so the field owns these four; macOS's own Control keys (Ctrl+A,
 * Ctrl+E, ...) stay the platform's.
 */
export type ShellEdit = "kill-line-before" | "kill-line-after" | "kill-word-before" | "yank";

export type ShellKill = Exclude<ShellEdit, "yank">;

export type MessageKey = ShellEdit | "recall" | "scroll-card-down" | "scroll-card-up";

/** Which message field heard the key: the main message, or a card's reply. */
export type MessageField = NonNullable<KeyContext["field"]>;

const MESSAGE_KEYS: Partial<Readonly<Record<CommandId, MessageKey>>> = {
  "message.delete-to-line-start": "kill-line-before",
  "message.delete-to-line-end": "kill-line-after",
  "message.delete-word-before": "kill-word-before",
  "message.put-back-deleted": "yank",
  "message.recall": "recall",
  "message.scroll-card-down": "scroll-card-down",
  "message.scroll-card-up": "scroll-card-up",
};

/**
 * What a keydown asks of a message field, through the app's keyboard
 * commands (`src/shared/keyboard.ts`, docs/keyboard.md): a shell edit or
 * card scroll in either field, or recall in the main message only. Recall is
 * Up or Ctrl+P (a shell's previous line) with nothing else held. Never
 * during an input method's composition, which uses Control keys of its own;
 * a held recall key brings back the message once and then moves the caret.
 * Its keys are the window's installed ones (`bindings`), so a key a person
 * changed in Keyboard settings works here the moment it is installed.
 */
export function messageKey(
  press: KeyPress,
  field: MessageField,
  bindings: Bindings = DEFAULT_BINDINGS,
): MessageKey | undefined {
  const id = commandFor(press, { field }, bindings);
  return id === undefined ? undefined : MESSAGE_KEYS[id];
}

/**
 * The undo keys, which a message field answers from its own history
 * (`composerHistory.ts`, docs/composer.md "Undo"): on a Mac ⌘Z steps back
 * and ⇧⌘Z steps forward; on a Ctrl system Ctrl+Z steps back and
 * Ctrl+Shift+Z or Ctrl+Y forward, on the layout's letter or the physical
 * key. An input method's composition keeps its keys.
 */
export function historyKey(
  press: KeyPress,
  system: KeySystem = "mac",
): "undo" | "redo" | undefined {
  if (press.composing) return undefined;
  if (system !== "mac") {
    if (chordMatches({ key: "z", ctrl: true }, press)) return "undo";
    if (
      chordMatches({ key: "z", ctrl: true, shift: true }, press) ||
      chordMatches({ key: "y", ctrl: true }, press)
    )
      return "redo";
    return undefined;
  }
  if (chordMatches({ key: "z", meta: true }, press)) return "undo";
  if (chordMatches({ key: "z", meta: true, shift: true }, press)) return "redo";
  return undefined;
}

/**
 * What a kill removes from `text`, as `[start, end)`. A selection is killed
 * whole. Otherwise: from the caret back to its line's start
 * (`kill-line-before`), from the caret on to its line's end
 * (`kill-line-after`), or back over any whitespace and then the run of
 * non-whitespace before it (`kill-word-before`, bash's Ctrl+W, so `src/app`
 * goes as one word). A line kill with the caret already at that edge of its
 * line takes the line break, so pressing it again joins the lines, as
 * macOS's Ctrl+K does. Empty when there is nothing to take.
 */
export function killRange(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  kill: ShellKill,
): { start: number; end: number } {
  if (selectionStart !== selectionEnd) {
    return {
      start: Math.min(selectionStart, selectionEnd),
      end: Math.max(selectionStart, selectionEnd),
    };
  }
  const caret = selectionEnd;
  if (kill === "kill-line-before") {
    const lineStart = caret === 0 ? 0 : text.lastIndexOf("\n", caret - 1) + 1;
    return { start: lineStart === caret ? Math.max(0, caret - 1) : lineStart, end: caret };
  }
  if (kill === "kill-line-after") {
    const found = text.indexOf("\n", caret);
    const lineEnd = found === -1 ? text.length : found;
    return { start: caret, end: lineEnd === caret ? Math.min(text.length, caret + 1) : lineEnd };
  }
  let start = caret;
  while (start > 0 && /\s/.test(text.charAt(start - 1))) start--;
  while (start > 0 && !/\s/.test(text.charAt(start - 1))) start--;
  return { start, end: caret };
}

/**
 * The kill buffer after a kill. A kill straight after another joins it in
 * the order the text stood, as a shell's does: Ctrl+K appends, Ctrl+U and
 * Ctrl+W put theirs in front. Any other kill replaces the buffer.
 */
export function joinKill(
  buffer: string,
  killed: string,
  kill: ShellKill,
  continues: boolean,
): string {
  if (!continues) return killed;
  return kill === "kill-line-after" ? buffer + killed : killed + buffer;
}
