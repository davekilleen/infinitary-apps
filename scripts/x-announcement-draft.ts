import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LedgerEntry } from "./release-announce.ts";
import { type CardPicture, type StableChanges, stableChanges } from "./release-card.ts";
import { xTextWeight } from "./x-release-text/index.ts";

export type XPicture = { name: string; alt: string; mime: "image/png" | "image/webp"; bytes: Buffer };
export type XDraft = { text: string; weight: number; pictures: XPicture[] };

export function fitXText(version: string, { previous, total }: StableChanges, titles: readonly string[], link: string) {
  const headline = `Infinitary ${version} is out: ${total} changes shipped since ${previous}.`;
  const short = `Infinitary ${version}: ${total} changes since ${previous}.`;
  const lines = titles.map((title) => `– ${title.replace(/\s+/g, " ").trim()}`);
  const attempt = (head: string, count: number, lead: string) => {
    const text = [head, lines.slice(0, count).join("\n"), lead + link].filter(Boolean).join("\n\n");
    return { text, weight: xTextWeight(text) };
  };
  for (const draft of [attempt(headline, lines.length, "Full release notes: "), attempt(headline, lines.length, "")]) {
    if (draft.weight <= 280) return draft;
  }
  for (let count = lines.length; count >= 0; count--) {
    const draft = attempt(short, count, "");
    if (draft.weight <= 280) return draft;
  }
  throw new Error("The X headline and What's new link do not fit in 280.");
}

/** The post: its text, the release card the Discord post shares, then the picked highlights' dark heroes. */
export async function buildXDraft(
  root: string, version: string, card: () => Promise<CardPicture>, highlights: readonly LedgerEntry[], link: string,
): Promise<XDraft> {
  const changes = stableChanges(root, version);
  const picks = highlights.slice(0, 3);
  const draft = fitXText(version, changes, picks.map((pick) => pick.title), link);
  const pictures: XPicture[] = [await card()];
  for (const { picture } of picks) {
    if (!picture?.dark) continue;
    if (!/^[a-z\d][a-z\d-]*\.webp$/i.test(picture.dark) || !picture.alt?.trim())
      throw new Error("A dark hero is missing its WebP file name or alt text.");
    const bytes = execFileSync("git", ["-C", root, "show", `v${version}:release-notes/pictures/${picture.dark}`]);
    if (bytes.length > 5_000_000) throw new Error(`The dark hero ${picture.dark} exceeds X's 5 MB limit.`);
    pictures.push({ name: picture.dark, alt: picture.alt, mime: "image/webp", bytes });
  }
  return { ...draft, pictures };
}

export function writeXPreview(dir: string, draft: XDraft): void {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  for (const { name, bytes } of draft.pictures) writeFileSync(join(root, name), bytes);
  const pictures = draft.pictures.map(({ name, alt, mime }) => ({ name, alt, mime }));
  writeFileSync(join(root, "post.json"), `${JSON.stringify({ text: draft.text, weight: draft.weight, pictures }, null, 2)}\n`);
}
