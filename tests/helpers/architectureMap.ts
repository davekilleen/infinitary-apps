import { fillMapPart } from "../../src/shared/mapPart";
import fixture from "./architectureMap.json" with { type: "json" };

export { fillMapPart };

/**
 * A map part's data block, as the Advanced architecture skill has a crewmate
 * fill it: map files written the way the skill shows for this project's own
 * top, its core and its main process, the files and lines `git ls-files`
 * counts in each part, and two comparisons read from real changes in this
 * project's history - one that rebuilt how a crewmate's turn moves, one that
 * retired the main process's panel folder.
 */
export const MAP_DATA = fixture;

export type MapData = typeof MAP_DATA;

/**
 * The map part whose data block names its data file by `src` and holds
 * nothing, as the skill has a crewmate write it on a card: a path before the
 * host keeps the file, the kept copy's address after.
 */
export function mapPartNaming(part: string, src: string): string {
  return fillMapPart(part, "").replace(
    '<script type="application/json" data-map>',
    `<script type="application/json" data-map src="${src}">`,
  );
}

/**
 * A map file the size of this project's core map, about 74,000 characters
 * without spacing: 53 parts in 8 groups, 20 outside boxes, 506 links and 17
 * machines. Its names and words are drawn from made-up syllables by a fixed
 * seed, so it packs no smaller than a map written in a project's own words.
 */
export function largeMapFile(seed = 1): {
  name: string;
  about: string;
  groups: { name: string; why: string }[];
  parts: { name: string; path: string; about: string; group: string }[];
  outside: { name: string; about: string }[];
  links: { from: string; to: string; why: string }[];
  machines: {
    name: string;
    in: string;
    about: string;
    states: string[];
    moves: { from: string; to: string; why: string; by: string }[];
  }[];
} {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const syllables = ["ka", "lo", "mi", "ren", "tas", "vo", "qui", "del", "sar", "po", "nu", "fen"];
  const vocabulary = Array.from({ length: 400 }, () =>
    Array.from({ length: 2 + Math.floor(next() * 2) }, () => pick(syllables)).join(""),
  );
  const said = (count: number) =>
    Array.from({ length: count + Math.floor(next() * count) }, () => pick(vocabulary)).join(" ");
  const groups = Array.from({ length: 8 }, (_, index) => ({
    name: `group ${index} ${pick(vocabulary)}`,
    why: said(6),
  }));
  const parts = Array.from({ length: 53 }, (_, index) => {
    const name = `${pick(vocabulary)}${index}`;
    return { name, path: `src/core/${name}`, about: said(10), group: pick(groups).name };
  });
  const outside = Array.from({ length: 20 }, (_, index) => ({
    name: `${pick(vocabulary)} outside ${index}`,
    about: said(5),
  }));
  const boxes = [...parts.map((part) => part.name), ...outside.map((box) => box.name)];
  const pairs = new Set<string>();
  const links: { from: string; to: string; why: string }[] = [];
  while (links.length < 506) {
    const from = pick(parts).name;
    const to = pick(boxes);
    if (from === to || pairs.has(`${from}>${to}`)) continue;
    pairs.add(`${from}>${to}`);
    links.push({ from, to, why: said(9) });
  }
  const machines = Array.from({ length: 17 }, (_, index) => {
    const states = Array.from({ length: 5 }, () => pick(vocabulary));
    return {
      name: `${pick(vocabulary)} machine ${index}`,
      in: pick(parts).name,
      about: said(6),
      states: states.map((name, at) => `${name}${at}`),
      moves: Array.from({ length: 6 }, (_, at) => ({
        from: `${states[at % 5]}${at % 5}`,
        to: `${states[(at + 1) % 5]}${(at + 1) % 5}`,
        why: said(5),
        by: pick(boxes),
      })),
    };
  });
  return { name: "core", about: said(12), groups, parts, outside, links, machines };
}
