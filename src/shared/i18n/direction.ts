/** The letters of `languages.ts`'s right-to-left scripts, and the mark that stands for one. */
const RIGHT_TO_LEFT_LETTER =
  /[\u200F\p{sc=Arab}\p{sc=Hebr}\p{sc=Thaa}\p{sc=Syrc}\p{sc=Nkoo}\p{sc=Adlm}\p{sc=Rohg}\p{sc=Mand}\p{sc=Samr}]/u;

/** Every letter of a line, in order, and any mark that stands for one. */
function lettersOf(line: string): string[] {
  return line.match(/[\p{L}\u200F]/gu) ?? [];
}

/** Whether a line's first letter reads right to left, which gives its direction to a text that takes one from it. */
export function opensRightToLeft(line: string): boolean {
  return RIGHT_TO_LEFT_LETTER.test(lettersOf(line)[0] ?? "");
}

/**
 * A right-to-left language's line, led by a right-to-left mark (U+200F)
 * when it opens with a Latin word, for a place that takes each text's
 * direction from its first letter, as iOS does. A line with no
 * right-to-left letter, such as a price or a name, stays as it is.
 */
export function ledRightToLeft(line: string): string {
  const turned =
    !opensRightToLeft(line) && lettersOf(line).some((letter) => RIGHT_TO_LEFT_LETTER.test(letter));
  return turned ? `\u200F${line}` : line;
}
