import { brotliCompressSync, deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { largeMapFile, MAP_DATA } from "../../../tests/helpers/architectureMap";
import { deflatedMap, packStoryMap, viewsForOlderHome } from "./storyMap";

/** A change view's data block whose comparison moved one link and one part on a core-sized map. */
function changeView() {
  const core = largeMapFile();
  const was = structuredClone(core);
  was.links.pop();
  was.parts.pop();
  return {
    maps: { "": MAP_DATA.maps[""], "src/core": core },
    counts: MAP_DATA.counts,
    compare: [{ label: "This pull request", files: [], was: { "src/core": was } }],
    open: { at: "src/core", changes: 0 },
  };
}

const inflated = (packed: string) =>
  JSON.parse(inflateRawSync(Buffer.from(packed, "base64")).toString());

describe("a story's packed map", () => {
  // INF-16025: a change view carries each changed map file at the head and at
  // the base, and deflate's 32 KB window never reaches the first copy.
  it("keeps a core-sized map file's second copy at about what the change moved", () => {
    const block = changeView();
    const text = JSON.stringify(block);
    expect(JSON.stringify(block.maps["src/core"]).length).toBeGreaterThan(70_000);

    const packed = packStoryMap(text);
    const headOnly = packStoryMap(JSON.stringify({ ...block, compare: [] }));
    const deflated = deflateRawSync(Buffer.from(text)).toString("base64");

    expect(packed.mapPacking).toBe("brotli");
    // The base's copy of the core map adds a few hundred characters, not a second map.
    expect(packed.map.length - headOnly.map.length).toBeLessThan(1_500);
    // Deflate pays for both copies, about twice brotli's whole block.
    expect(deflated.length).toBeGreaterThan(packed.map.length * 1.8);
    // With the story's own words beside it, the map leaves most of the story's 60,000 characters.
    expect(packed.map.length).toBeLessThan(35_000);
  });

  it("is drawn on the merge card deflated raw, as every reader's map part reads a packed block", () => {
    const block = changeView();
    expect(inflated(deflatedMap(packStoryMap(JSON.stringify(block))))).toEqual(block);
  });

  it("keeps a story saved before the packing drawing from its deflated map", () => {
    const saved = deflateRawSync(Buffer.from(JSON.stringify(MAP_DATA))).toString("base64");
    expect(deflatedMap({ map: saved })).toBe(saved);
    expect(inflated(deflatedMap({ map: saved }))).toEqual(MAP_DATA);
  });

  it("goes to a home without the packing deflated raw, with no packing named", () => {
    const block = changeView();
    const views: { id: string; caption: string; map?: string; mapPacking?: "brotli" }[] = [
      {
        id: "screen",
        caption: "The screen",
      },
      {
        id: "map",
        caption: "What this change moves on the map",
        ...packStoryMap(JSON.stringify(block)),
      },
    ];
    const older = viewsForOlderHome(views);
    expect(older[0]).toBe(views[0]);
    expect(older[1]).not.toHaveProperty("mapPacking");
    expect(older[1]).toMatchObject({ id: "map", caption: "What this change moves on the map" });
    expect(inflated(older[1]?.map ?? "")).toEqual(block);
  });

  it("refuses in words a map that unpacks past 4 MB or not at all", () => {
    const bomb = brotliCompressSync(Buffer.alloc(5 * 1024 * 1024, 32)).toString("base64");
    expect(() => deflatedMap({ map: bomb, mapPacking: "brotli" })).toThrow(
      /^Story map refused: the packed map does not unpack to at most 4 MB of map data/,
    );
    const deflated = deflateRawSync(Buffer.from(JSON.stringify(MAP_DATA))).toString("base64");
    expect(() => deflatedMap({ map: deflated, mapPacking: "brotli" })).toThrow(
      /^Story map refused/,
    );
  });
});
