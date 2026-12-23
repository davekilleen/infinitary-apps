import type { TaskActivityLine } from "./tasks.ts";

/**
 * Where a line's words name a change by its label (`#612`, or a branch's
 * name): the label as a whole token, with "pull request " or "PR " just
 * before it, so the link reads as the words the line says. Only a change
 * with a page on the web, and only its first mention.
 */
export function changeSpan(
  text: string,
  label: string | undefined,
  url: string | undefined,
): TaskActivityLine["change"] {
  if (!label || !url || !/^https:\/\//.test(url)) return undefined;
  for (let at = text.indexOf(label); at >= 0; at = text.indexOf(label, at + 1)) {
    const before = text[at - 1];
    const after = text[at + label.length];
    if (before && /[\w#/-]/.test(before)) continue;
    if (after && /[\w/-]/.test(after)) continue;
    const lead = /(?:pull request|PR) $/i.exec(text.slice(Math.max(0, at - 13), at));
    return { url, from: lead ? at - lead[0].length : at, to: at + label.length };
  }
  return undefined;
}

/**
 * A line's link once its words are worded in another language: the
 * change's label as a whole token in the new words, since the words around
 * it, such as "pull request", read otherwise there. Undefined when the new
 * words do not name the label.
 */
export function wordedChangeSpan(
  english: string,
  worded: string,
  change: NonNullable<TaskActivityLine["change"]>,
): TaskActivityLine["change"] {
  if (worded === english) return change;
  const label = english.slice(change.from, change.to).replace(/^(?:pull request|PR) /i, "");
  return changeSpan(worded, label, change.url);
}
