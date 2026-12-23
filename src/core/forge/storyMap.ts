import { brotliCompressSync, brotliDecompressSync, constants, deflateRawSync } from "node:zlib";

/**
 * A story's map view as it is saved (`docs/forge.md`, "A map view"): the map
 * part's data block in base64, packed as `mapPacking` names.
 */
export type StoryMap = { map: string; mapPacking?: "brotli" };

/**
 * The most a packed map unpacks to. Preparation reads a data block of at most
 * 1 MB and writes it again without its spacing; this bounds what an unpacking
 * may allocate for a block packed anywhere else.
 */
const UNPACKED_MAX = 4 * 1024 * 1024;

/**
 * A data block packed for a story. A change view carries each changed map file
 * twice, at the head in `maps` and at the base in `compare`, so a large map
 * outgrows the story's limit under deflate, whose 32 KB window never reaches
 * back to the first copy. Brotli's 16 MB window does, so the second copy costs
 * about what the change moved.
 */
export function packStoryMap(text: string): Required<StoryMap> {
  const bytes = Buffer.from(text);
  const packed = brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  });
  return { map: packed.toString("base64"), mapPacking: "brotli" };
}

/**
 * The map packed as every reader of the map part reads a packed block,
 * deflated raw and in base64. Every window and phone draws the merge card
 * with its own build's part, so the saved packing never reaches one.
 */
export function deflatedMap(view: StoryMap): string {
  if (view.mapPacking === undefined) return view.map;
  let text: Buffer;
  try {
    text = brotliDecompressSync(Buffer.from(view.map, "base64"), {
      maxOutputLength: UNPACKED_MAX,
    });
  } catch {
    throw new Error(
      "Story map refused: the packed map does not unpack to at most 4 MB of map data. Prepare the story again, with fewer map files if it is large.",
    );
  }
  return deflateRawSync(text).toString("base64");
}

/**
 * A story's views as a home without `story-map-packing` reads them: its
 * strict schema refuses `mapPacking`, so the map goes deflated as before, and
 * that home measures it against the story's limit as it always has.
 */
export function viewsForOlderHome<View extends { id: string } & Partial<StoryMap>>(
  views: readonly View[],
): View[] {
  return views.map((view) => {
    if (view.map === undefined || view.mapPacking === undefined) return view;
    const { mapPacking, ...rest } = view;
    return { ...rest, map: deflatedMap({ map: view.map, mapPacking }) } as View;
  });
}
