import type { PrivateDetailKind } from "./cardLinks";
import { KEY_FORMATS } from "./keyFormats";

/**
 * The one list of private details the app finds in words (docs/private-details.md): file paths, computer names,
 * email and network addresses, and keys in a format the app knows (`KEY_FORMATS`). An explicit list, never a
 * completeness claim: words in no form here are not found, and text inside a picture never is.
 *
 * Each reader selects its own kinds from it. The Share panel hides every kind in a shared copy
 * (docs/card-links.md, "The Share panel"), /feedback refuses a draft holding emails, network addresses and keys
 * (docs/feedback.md, "The guard"), and the screen hides only what a viewer could use against the person: emails,
 * network addresses written as numbers and keys (`ON_SCREEN_KINDS`). It holds no Node module, so a window and a
 * card's page read the same patterns.
 */

const LETTER = String.raw`\p{L}\p{N}`;
const SEGMENT = `[${LETTER}_.@+%-]+`;
// A segment may hold single spaces ("Application Support") only when another segment follows it, so a path at the
// end of a sentence never takes the words after it.
const INNER = `/${SEGMENT}(?: ${SEGMENT})*(?=/)`;
/** A path never ends on the period or comma that ends its sentence. */
const NO_SENTENCE_END = "(?<![.,;:!?])";
const PATHS = [
  // A path from the root, of two segments at least, or from the home folder; never one inside an address.
  new RegExp(
    `(?<![${LETTER}_:/.~%-])(?:~(?:${INNER})*/${SEGMENT}|(?:${INNER})+/${SEGMENT})${NO_SENTENCE_END}`,
    "gu",
  ),
  new RegExp(`\\bfile:\\/\\/\\/?[^\\s"'<>]+${NO_SENTENCE_END}`, "gu"),
  new RegExp(
    String.raw`\b[A-Za-z]:\\(?:[^\\\s"'<>|:*?]+\\)*[^\\\s"'<>|:*?]*${NO_SENTENCE_END}`,
    "gu",
  ),
];
/**
 * Paths in someone's home folder, as a file about to be published may hold them
 * (`src/core/plugins/listingScan.ts`): `named` spells out a user's folder, a backslash doubled as code writes it
 * included, and `short` starts from `~`. Read as written, since source text has no sentences; never a part of an
 * address or of a relative path, such as `https://site.example/home/page`.
 */
export const PUBLISHED_HOME_PATHS = {
  named: [
    new RegExp(
      `(?<![${LETTER}_.@}$~/-])(?:file:\\/\\/)?/(?:Users|home)/(?!Shared/)${SEGMENT}`,
      "gu",
    ),
    new RegExp(
      String.raw`(?<![${LETTER}])[A-Za-z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/)(?!Public)${SEGMENT}`,
      "gu",
    ),
  ],
  short: [new RegExp(`(?<![${LETTER}_.@}$~/-])~/${SEGMENT}`, "gu")],
} as const;
const EMAIL = new RegExp(String.raw`[${LETTER}._%+-]+@[${LETTER}.-]+\.\p{L}{2,}`, "gu");
// An octet may carry leading zeros (`192.168.01.20`), as people and some tools write it.
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|[01]?\d?\d)`;
// An IPv6 address stands apart from words: no letter, digit or underscore touches it, so code such as `std::fs` or a
// style rule's `a::before` is never one. One colon after a word may lead it, as in `addr:fe80::1`; two never do.
const V6_BEFORE = String.raw`(?:(?<![\p{L}\p{N}_:])|(?<=[\p{L}\p{N}_]:))`;
// A colon may end the sentence's clause after one ("answered on fe80::1: done"), never continue its groups.
const V6_AFTER = String.raw`(?![\p{L}\p{N}_]|:[\p{L}\p{N}_:])`;
/** Network addresses written as numbers: IPv4 and IPv6. */
const NUMBERED_ADDRESSES = [
  new RegExp(String.raw`(?<![\d.])${OCTET}(?:\.${OCTET}){3}(?![\d.]*\d)`, "gu"),
  new RegExp(`${V6_BEFORE}(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}${V6_AFTER}`, "gu"),
  new RegExp(
    `${V6_BEFORE}[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*::(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*)?${V6_AFTER}`,
    "gu",
  ),
];
/** A computer's name on the local network, such as `studio-mac.local`: an address by name, a computer name on screen. */
const LOCAL_NAMES = new RegExp(
  String.raw`\b[${LETTER}-]+(?:\.[${LETTER}-]+)*\.(?:local|lan|internal|home\.arpa)\b`,
  "gu",
);
// The name ends where no letter, hyphen or further label follows; a sentence's period may.
const LOCAL_SUFFIX = String.raw`\.(?:local|lan|internal|home\.arpa)(?![${LETTER}-]|\.[${LETTER}])`;
/**
 * An email whose domain is no local network's name: `sam@studio-mac.local` is a user name on a computer, which the
 * screen leaves drawn (`SSH_ADDRESS`).
 */
const SCREEN_EMAIL = new RegExp(
  String.raw`[${LETTER}._%+-]+@(?![${LETTER}.-]*${LOCAL_SUFFIX})[${LETTER}.-]+\.\p{L}{2,}`,
  "gu",
);
/**
 * A user name at a computer's local name, such as `sam@studio-mac.local`: drawn on screen, and refused by the
 * feedback guard as an email address, as every address with an @ is there.
 */
export const SSH_ADDRESS = new RegExp(`[${LETTER}._%+-]+@[${LETTER}.-]*${LOCAL_SUFFIX}`, "gu");

/** One detail found. `keys` holds the ranges of a path that read as a key, which stay hidden when the path is shown. */
export type FoundDetail = {
  kind: PrivateDetailKind;
  start: number;
  end: number;
  text: string;
  keys?: readonly { start: number; end: number }[];
};

/**
 * `finds`, in the order they appear, with those that overlap as one that covers them all, so no part of an address or
 * a key stays readable beside the other. The longest find names the kind: `xai-team@example.com` is an email, though
 * its name reads as a key. Of two as long, the one listed first does.
 */
function joinOverlaps<K extends string>(
  text: string,
  finds: readonly { kind: K; start: number; end: number }[],
): { kind: K; start: number; end: number; text: string }[] {
  const joined: { kind: K; start: number; end: number; longest: number }[] = [];
  for (const { kind, start, end } of [...finds].sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (!last || start >= last.end) {
      joined.push({ kind, start, end, longest: end - start });
      continue;
    }
    last.end = Math.max(last.end, end);
    if (end - start > last.longest) {
      last.kind = kind;
      last.longest = end - start;
    }
  }
  return joined.map(({ kind, start, end }) => ({ kind, start, end, text: text.slice(start, end) }));
}

/** Earlier kinds win where two finds overlap; keys, emails and paths that overlap are joined first (`find`). */
const RANK: Record<PrivateDetailKind, number> = {
  key: 0,
  path: 1,
  email: 2,
  address: 3,
  computer: 4,
};

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The finder for one first mate's computers: their names as it knows them, each as a whole word in any case. */
export class PrivateDetailFinder {
  private readonly computers: RegExp | undefined;

  constructor(computerNames: readonly string[]) {
    const names = [
      ...new Set(computerNames.map((name) => name.trim()).filter((name) => name.length >= 3)),
    ].sort((a, b) => b.length - a.length);
    this.computers =
      names.length > 0
        ? new RegExp(`(?<![${LETTER}])(?:${names.map(escaped).join("|")})(?![${LETTER}])`, "giu")
        : undefined;
  }

  /**
   * Every private detail in `text`, earlier kinds first where two overlap, in the order they appear. An email and a
   * key that overlap are one find covering both, and always a key: the Share panel lets its author show an email
   * again, never a key. A path and a key that overlap are one find too, but a path, its `keys` naming the parts that
   * stay hidden: a folder such as `xai-demo` only looks like a key, so its author can still show the rest of the path.
   */
  find(text: string): FoundDetail[] {
    const all: FoundDetail[] = [];
    const add = (kind: PrivateDetailKind, pattern: RegExp) => {
      for (const match of text.matchAll(pattern))
        all.push({ kind, start: match.index, end: match.index + match[0].length, text: match[0] });
    };
    for (const pattern of Object.values(KEY_FORMATS)) add("key", pattern);
    const keys = [...all];
    add("email", EMAIL);
    const joined = joinOverlaps(text, all).map((found) =>
      keys.some((key) => key.start < found.end && found.start < key.end)
        ? { ...found, kind: "key" as const }
        : found,
    );
    all.splice(0, all.length, ...joined);
    for (const pattern of PATHS) add("path", pattern);
    const secret = joined.filter((found) => found.kind === "key");
    const pathsAndKeys = all.filter((found) => found.kind !== "email");
    const whole = joinOverlaps(text, pathsAndKeys).map((found): FoundDetail => {
      const inside = secret.filter((key) => key.start < found.end && found.start < key.end);
      if (inside.length === 0) return found;
      return inside.some((key) => key.start === found.start && key.end === found.end)
        ? { ...found, kind: "key" }
        : { ...found, kind: "path", keys: inside };
    });
    all.splice(0, all.length, ...joined.filter((found) => found.kind === "email"), ...whole);
    for (const pattern of NUMBERED_ADDRESSES) add("address", pattern);
    add("address", LOCAL_NAMES);
    if (this.computers) add("computer", this.computers);
    all.sort((a, b) => RANK[a.kind] - RANK[b.kind] || b.end - b.start - (a.end - a.start));
    const kept: FoundDetail[] = [];
    for (const found of all)
      if (!kept.some((other) => found.start < other.end && other.start < found.end))
        kept.push(found);
    return kept.sort((a, b) => a.start - b.start);
  }
}

/**
 * The kinds the screen hides (the captain's answer on what counts: "only information that when exposed can be used
 * to affect the user. like email, ip address, keys etc."): names, computer names, user names and folder paths stay
 * drawn, as does a network address by its local name.
 */
export type OnScreenKind = "email" | "address" | "key";

export type OnScreenDetail = { kind: OnScreenKind; start: number; end: number; text: string };

/**
 * The patterns the screen hides, as `onScreenDetails` reads them, finds that overlap hidden as one; a card's page reads
 * the same sources in its bridge (`FRAME_PRIVATE_SCRIPT`). Paths are not among them,
 * so an email or a key inside a path is hidden while the rest of the path stays drawn.
 */
export const ON_SCREEN_PATTERNS: ReadonlyArray<{ kind: OnScreenKind; pattern: RegExp }> = [
  ...Object.values(KEY_FORMATS).map((pattern) => ({ kind: "key" as const, pattern })),
  { kind: "email", pattern: SCREEN_EMAIL },
  ...NUMBERED_ADDRESSES.map((pattern) => ({ kind: "address" as const, pattern })),
];

/**
 * Whether `text` may hold a detail the screen hides: every on-screen pattern needs one of these, so text without
 * any is skipped unread, which keeps a long page's pass short. A test plants a sample of every `KEY_FORMATS` name
 * and every other on-screen kind to hold it to `ON_SCREEN_PATTERNS`.
 */
export const ON_SCREEN_HINT =
  /@|\d\.\d|[0-9A-Fa-f]:[0-9A-Fa-f:]|sk-|xai-|gh[opusr]_|github_pat_|glpat-|ATATT|-----BEGIN|AKIA|xox[abprs]-|GOCSPX-|AIza/;

/** The details the screen hides in `text`, in the order they appear, none overlapping. */
export function onScreenDetails(text: string): OnScreenDetail[] {
  if (!ON_SCREEN_HINT.test(text)) return [];
  return joinOverlaps(
    text,
    ON_SCREEN_PATTERNS.flatMap(({ kind, pattern }) =>
      Array.from(text.matchAll(pattern), (match) => ({
        kind,
        start: match.index,
        end: match.index + match[0].length,
      })),
    ),
  );
}
