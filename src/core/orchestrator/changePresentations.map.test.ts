import { copyFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { largeMapFile, MAP_DATA } from "../../../tests/helpers/architectureMap";
import { arrange, HEAD, TASK } from "../../../tests/helpers/changePresentationsHarness";
import { stageChangePresentation } from "../pi/changePresentation";

describe("a story's map view", () => {
  // INF-16025: the block holds a map file the size of this project's core map
  // at the head and at the base, beside about 16,000 characters of the story's
  // own words, as the story that found the limit had.
  it("saves a map view carrying a core-sized map at both versions within the story's limit", async () => {
    const at = await arrange();
    const core = largeMapFile();
    const was = structuredClone(core);
    was.links.pop();
    const block = {
      maps: { "": MAP_DATA.maps[""], "src/core": core },
      counts: MAP_DATA.counts,
      compare: [{ label: "This pull request", files: [], was: { "src/core": was } }],
      open: { at: "src/core", changes: 0 },
    };
    writeFileSync(join(at.worktree, "map-data.json"), JSON.stringify(block, null, 2));
    copyFileSync(
      resolve("release-notes/pictures/advanced-architecture-dark.webp"),
      join(at.worktree, "map.webp"),
    );
    const checkedLine = "A check this change ran and what it showed. ".repeat(40).trim();
    const story = {
      ...at.draft,
      noPicture: "The turn's states are internal; nothing on screen changes.",
      verification: Array.from({ length: 8 }, () => checkedLine),
      views: [
        {
          id: "map",
          caption: "What this change moves on the map",
          kind: "changed" as const,
          map: "map-data.json",
          before: [],
          after: [
            {
              path: "map.webp",
              alt: "The core's map with one link gone",
              captureHead: HEAD,
              inspected: true as const,
              faults: [],
            },
          ],
        },
      ],
    };
    const staged = await stageChangePresentation(story, {
      taskId: TASK,
      worktree: at.worktree,
      dir: at.media,
    });
    expect(JSON.stringify({ ...staged, views: [] }).length).toBeGreaterThan(15_000);
    await expect(at.service.prepare(TASK, staged, at.forge)).resolves.toBe(1);
    await at.publish();

    const card = await at.service.completion(TASK, 1, HEAD);
    const packed = card.body.match(
      /<script type="application\/json" data-map data-packed>\n([A-Za-z0-9+/=]+)\n<\/script>/,
    )?.[1];
    expect(packed && JSON.parse(inflateRawSync(Buffer.from(packed, "base64")).toString())).toEqual(
      block,
    );
  });
});
