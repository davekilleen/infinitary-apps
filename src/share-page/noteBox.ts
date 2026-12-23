import { type EnterAction, type EnterKeys, enterAction } from "@shared/enterKeys";

/**
 * The note box on a shared card's page answers as the app's card reply field does (docs/card-links.md, "Notes"; the
 * design skill's `components/cards/CardThread.prompt.md`): one line at rest, or its placeholder's lines where a
 * phone wraps them, that grows with its words, and Enter from the composer's own table.
 */

/** Five lines, where the app's reply field stops growing inside a card (`REPLY_LINE_CAP` in `CardThread.tsx`). */
export const NOTE_LINE_CAP = 5;

/**
 * What an Enter does in the note box. On a computer it is the app's reply field: Enter posts and Shift or Option
 * adds a line. On a touch screen it is the phone apps' reply field: Return adds a line, since an on-screen keyboard
 * has no Shift+Return, and Post or Cmd+Return from a keyboard posts (docs/ios.md).
 */
export function noteEnter(keys: Omit<EnterKeys, "recording">, touch: boolean): EnterAction {
  const action = enterAction({ ...keys, recording: false });
  return action === "send" && touch && !keys.meta && !keys.ctrl ? "newline" : action;
}

/**
 * What the field measures of itself, in CSS pixels; `scrollHeight` counts its padding but not its border, and for an
 * empty field it is its placeholder's height.
 */
export type NoteFieldMetrics = {
  line: number;
  padding: number;
  border: number;
  scrollHeight: number;
};

/**
 * The field's border-box height: its words' lines from one up to `NOTE_LINE_CAP`, and whether it scrolls past them.
 * It counts whole lines, since engines round `scrollHeight` to a pixel differently: Firefox rounds down, so five
 * lines read short of five and the box would stop under its cap with the last line cut.
 */
export function noteFieldHeight(metrics: NoteFieldMetrics): { height: number; scrolls: boolean } {
  const { line, padding, border, scrollHeight } = metrics;
  const lines = Math.max(1, Math.round((scrollHeight - padding) / line));
  return {
    height: Math.min(lines, NOTE_LINE_CAP) * line + padding + border,
    scrolls: lines > NOTE_LINE_CAP,
  };
}
