import { PrivateDetailFinder } from "@shared/privateDetails";
import { describe, expect, it } from "vitest";
import { pickFrom, seededRandom } from "../../../tests/helpers/seededRandom";
import { detailsIn, hideIn } from "./privateDetails";

/**
 * A finding of the change that hid key-like emails whole: a key won over the path it sat in, so
 * `~/Projects/xai-demo/README.md` kept its other folders readable in a shared copy, though the Share panel hides
 * paths, and `/Users/sam/xai-demo` kept the user name.
 *
 * Formal verification, property test. The rule: a path the Share panel hides is hidden whole when parts of it read as
 * a key, and showing it shows every part but those, in the panel's list and in the copy. Each text and both of its
 * copies are written side by side as it is built, never read back from the code under test.
 */

const MARK = "•••••";
const finder = new PrivateDetailFinder([]);

/** Words of a text, as the copy reads with every detail hidden and with every detail the author can show shown. */
type Words = { text: string; hidden: string; shown: string };

function generator(seed: number) {
  const next = seededRandom(seed);
  const pick = <T>(items: readonly T[]): T => pickFrom(next, items);
  const letters = (min: number, max: number) =>
    Array.from({ length: min + Math.floor(next() * (max - min + 1)) }, () =>
      pick([..."abcdefghijklmnopqrstuvwxyz"]),
    ).join("");
  const key = () =>
    pick([
      () => `xai-${letters(1, 8)}`,
      () => `sk-${letters(10, 14)}`,
      () => `glpat-${letters(1, 8)}`,
      () => `xoxb-${letters(1, 8)}`,
      () => `ghp_${letters(4, 12)}`,
      () => `${letters(1, 6)}@xai-${letters(1, 6)}.com`,
      () => `xai-${letters(1, 6)}@example.com`,
    ])();
  const folder = () =>
    pick(["Projects", "print-shop", "src", "notes_2", "Zürich", "東京", ".config"]);
  /** A path of one to five parts under its root, `keys` of them holding a key's form at any place, the last included. */
  const path = (keys: number): Words => {
    const [root, slash, between] = pick([
      ["/Users/sam/", "/", "Application Support"],
      ["~/", "/", "Application Support"],
      ["file:///Users/sam/", "/", "Application%20Support"],
      ["C:\\Users\\sam\\", "\\", "AppData"],
    ] as const);
    const count = Math.max(keys, 1 + Math.floor(next() * 5));
    const holding = new Set<number>();
    while (holding.size < keys) holding.add(Math.floor(next() * count));
    let text: string = root;
    let shown: string = root;
    for (let part = 0; part < count; part++) {
      const last = part === count - 1;
      if (holding.has(part)) {
        const secret = key();
        const before = secret.includes("@") ? "" : pick(["", "", "my.", "é"]);
        const after = secret.includes("@") ? "" : pick(["", "", ".old", ".md"]);
        text += before + secret + after;
        shown += before + MARK + after;
      } else {
        const name = last ? pick(["README.md", "notes"]) : pick([folder(), between]);
        text += name;
        shown += name;
      }
      if (!last) {
        text += slash;
        shown += slash;
      }
    }
    return { text, hidden: MARK, shown };
  };
  const plain = (text: string): Words => ({ text, hidden: text, shown: text });
  const piece = (): Words =>
    pick([
      () => path(1),
      () => path(1),
      () => path(2),
      () => path(0),
      () => ({ text: key(), hidden: MARK, shown: "" }),
      () => plain(pick(["the invoice", "Zürich", "version 1.4.2", "std::fs"])),
    ])();
  return { pick, piece, plain };
}

describe("a path holding a key's form in a shared copy", () => {
  const SEED = 17607;
  const CASES = 3000;

  it(`is hidden whole, and shown again without the key, for ${CASES} texts, seed ${SEED}`, () => {
    const { pick, piece, plain } = generator(SEED);
    for (let round = 0; round < CASES; round++) {
      const pieces: Words[] = [];
      for (let left = pick([1, 2, 3, 4]); left > 0; left--)
        pieces.push(plain(pick([" ", ", ", "\n", " (", ": ", ". "])), piece());
      pieces.push(plain(pick(["", ".", ", then", "\n"])));
      const text = pieces.map((each) => each.text).join("");
      const hidden = pieces.map((each) => each.hidden).join("");
      // A key alone has nothing to show, so it reads as the mark in both copies.
      const shown = pieces.map((each) => each.shown || each.hidden).join("");

      expect(hideIn(finder, text, new Set(), []), JSON.stringify(text)).toBe(hidden);
      const details = detailsIn(finder, [text], new Set());
      expect(
        hideIn(finder, text, new Set(details.map(({ id }) => id)), []),
        JSON.stringify(text),
      ).toBe(shown);
      const listed = details.flatMap((detail) => (detail.kind === "path" ? [detail.text] : []));
      const paths = pieces.flatMap((each) =>
        each.hidden === MARK && each.shown ? [each.shown] : [],
      );
      expect(listed, JSON.stringify(text)).toEqual([...new Set(paths)]);
    }
  });

  // A key's form may hold characters a path's folder does not, so it runs on where the path stops.
  it.each([
    ["~/keys/ATATT3xFf=Tq9wE8", `~/keys/${MARK}`],
    [
      "/Users/sam/-----BEGIN PRIVATE KEY-----\nMIGHAgEA\n-----END PRIVATE KEY-----",
      `/Users/sam/${MARK}`,
    ],
  ])("hides a path and the key that runs past it as one: %j", (path, shown) => {
    const text = `It wrote ${path} today.`;
    expect(hideIn(finder, text, new Set(), [])).toBe(`It wrote ${MARK} today.`);
    const ids = detailsIn(finder, [text], new Set()).map(({ id }) => id);
    expect(hideIn(finder, text, new Set(ids), [])).toBe(`It wrote ${shown} today.`);
  });
});
