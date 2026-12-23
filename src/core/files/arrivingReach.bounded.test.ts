import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { HOME_PACK_ORDER, type HomeMoveOrderChannel } from "@shared/homeMove";
import { PHONE_DOOR_FOLDER } from "@shared/phoneLink";
import { describe, expect, it, vi } from "vitest";
import { destination, finished, move, oldHome } from "../../../tests/helpers/homeMoveHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { loadOrCreateHomeIdentity } from "../devices/identity";
import { ARRIVING_FILES, HOME_ARRIVING_DIR } from "../homeMove/record";
import { FileReach, FileRefusal, isProtectedFile, protectedPlaces } from "./fileReach";

// The move's git runs at the test run's own priority (docs/test-cohorts.md, "Budgets").
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// Two real moves, each with git and SQLite backups, then every file they left
// asked of four readers (docs/test-cohorts.md, "Budgets").
vi.setConfig({ testTimeout: 10_000 });

/**
 * INF-15966: a move copies the first mate's record into the destination
 * work folder's `home-arriving/<move>/files/`, the home's key and the
 * integrations' settings among it, and a move that fails before the stop
 * leaves it there for the next one (docs/helper.md, "Where it keeps its
 * data"). The files command refuses there what it refuses in the app data
 * folder the record came from, and copies the rest, as it does there
 * (docs/files.md, "What is refused").
 *
 * A bounded check over the real move: the old home holds a file in every
 * place the files command refuses in an app data folder; two moves in turn
 * fail before the stop, the second taking what the first left into a folder
 * of its own; after each, every file of a record under `home-arriving/` is
 * asked of every reader that computer has - its work run's reach, its own
 * first mate's, and a card's files check beside each - named as it is and
 * through a link, by reaches that looked before either move was made; and
 * every other file the old home holds is asked at its place in each record,
 * where the move carried nothing, of the two reaches by its name, which
 * refuse a place of sign-ins before anything is there to read.
 */

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** The old home, with a file in every place the files command refuses in an app data folder. */
function oldHomeSignedIn() {
  const old = oldHome();
  const data = old.userData;
  loadOrCreateHomeIdentity(join(data, "devices"));
  writeJson(join(data, "integrations", "mcp.json"), { servers: [{ id: "notes", env: "kept" }] });
  writeJson(join(data, "integrations", "google.json"), { as: "builder@example.com" });
  // Where an earlier version kept an integration's keys (docs/integrations.md).
  writeJson(join(data, "integrations", "secrets", "google", "secrets.json"), { refresh: "kept" });
  writeJson(join(data, "auth", "claude.json"), {});
  writeJson(join(data, "accounts", "registry.json"), { version: 1, accounts: [], pins: {} });
  writeJson(join(data, "forges", "github.com", "sign-in.json"), {});
  mkdirSync(join(data, "sign-in", "ssh-key"), { recursive: true });
  writeFileSync(join(data, "sign-in", "ssh-key", "id_ed25519"), "key");
  writeJson(join(data, "web-sign-ins", "docs.example.com.json"), {});
  writeJson(join(data, "task-channel", "key.json"), {});
  writeJson(join(data, PHONE_DOOR_FOLDER, "door.json"), {});
  writeJson(join(data, "pi-agent", "auth.json"), {});
  writeJson(join(data, "joined", "home.json"), {});
  writeJson(join(data, "decisions", "kept.json"), {});
  writeJson(join(data, "knowledge", "concepts.json"), []);
  return old;
}

function filesUnder(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(path);
    }
  };
  walk(root);
  return found.sort();
}

function reachOf(places: string[], home: string): FileReach {
  return new FileReach({
    home,
    protectedPlaces: places,
    stagingDir: join(scratchDir("infinitary-arriving-reach-staging-"), "set-aside"),
  });
}

/** Whether the files command refuses the file as one of the app's own sign-ins or keys. */
async function refused(reach: FileReach, path: string): Promise<boolean> {
  try {
    const copy = await reach.answer("inf:files:snapshot", [{ path }]);
    await reach.answer("inf:files:release", [{ id: copy.id }]);
    return false;
  } catch (error) {
    if (!(error instanceof FileRefusal)) throw error;
    return error.message.includes("app's own sign-ins or keys");
  }
}

/** A move that fails before the stop once the record crossed, so that computer keeps what arrived. */
function failingBeforeStop(old: ReturnType<typeof oldHome>, to: ReturnType<typeof destination>) {
  let crossed = false;
  return move(old, to, {
    speaksResume: () => true,
    ask: async (_id, channel, args) => {
      if (channel === HOME_PACK_ORDER) crossed = true;
      const answer = await to.incoming.answer(
        channel as HomeMoveOrderChannel,
        JSON.parse(JSON.stringify(args)),
      );
      return JSON.parse(JSON.stringify(answer));
    },
    dial: async () => {
      if (crossed) throw new Error("connect ECONNREFUSED");
    },
  });
}

async function failedBeforeStop(
  old: ReturnType<typeof oldHome>,
  to: ReturnType<typeof destination>,
) {
  const { outgoing, progress } = failingBeforeStop(old, to);
  expect((await outgoing.start("mini")).ok).toBe(true);
  expect((await finished(progress)).stage).toBe("failed");
}

describe("the files command beside a first mate moving here", () => {
  it("refuses the sign-ins and keys in every move's record waiting in the work folder, as in the app data folder", async () => {
    const old = oldHomeSignedIn();
    const to = destination();
    const workDir = join(to.homeData, "work");
    const arriving = join(workDir, HOME_ARRIVING_DIR);
    const link = join(to.root, "arriving-link");
    symlinkSync(arriving, link);
    // What the app data folder the record came from refuses: the rule's own measure.
    const there = reachOf(
      protectedPlaces({ userData: old.userData, home: old.homeDir }),
      old.homeDir,
    );
    // Every reader on that computer, as the app builds each, each looking once before any move.
    const workPlaces = protectedPlaces({ userData: to.homeData, home: to.homeDir, workDir });
    const homePlaces = protectedPlaces({ userData: to.homeData, home: to.homeDir });
    const workRun = reachOf(workPlaces, to.homeDir);
    const ownFirstMate = reachOf(homePlaces, to.homeDir);
    await workRun.answer("inf:files:list", [{ path: workDir }]);
    await ownFirstMate.answer("inf:files:list", [{ path: workDir }]);
    type Reader = [string, (path: string) => Promise<boolean>];
    const reaches: Reader[] = [
      ["the work run's reach", (path) => refused(workRun, path)],
      ["its own first mate's reach", (path) => refused(ownFirstMate, path)],
    ];
    // A card's files take only a file that is there.
    const cardFiles: Reader[] = [
      ["a card's files from the work run", (path) => isProtectedFile(path, workPlaces)],
      ["a card's files from its own first mate", (path) => isProtectedFile(path, homePlaces)],
    ];

    /** Each path in a record under `home-arriving/` a reader answers otherwise than the app data folder does. */
    const look = async () => {
      const mismatched: string[] = [];
      const refusedThere = new Set<string>();
      const refusedByName = new Set<string>();
      const homeFiles = filesUnder(old.userData).map((path) => relative(old.userData, path));
      for (const move of readdirSync(arriving)) {
        const files = join(arriving, move, ARRIVING_FILES);
        const held = new Set(filesUnder(files).map((path) => relative(files, path)));
        for (const record of new Set([...held, ...homeFiles])) {
          const wanted = await refused(there, join(old.userData, record));
          const path = join(files, record);
          if (held.has(record)) {
            if (wanted) refusedThere.add(record.split(sep).join("/"));
            for (const named of [path, join(link, relative(arriving, path))])
              for (const [reader, refuses] of [...reaches, ...cardFiles])
                if ((await refuses(named)) !== wanted)
                  mismatched.push(`${reader} ${wanted ? "copies" : "refuses"} ${named}`);
          } else {
            if (wanted) refusedByName.add(record.split(sep).join("/"));
            for (const [reader, refuses] of reaches)
              if ((await refuses(path)) !== wanted)
                mismatched.push(`${reader} ${wanted ? "lets through" : "refuses"} ${path}`);
          }
        }
      }
      return {
        mismatched,
        refusedThere: [...refusedThere].sort(),
        refusedByName: [...refusedByName].sort(),
      };
    };
    // What a move leaves of the places refused in an app data folder: the
    // places it carries (`RECORD_ROOTS`), and those it never does, empty.
    const refusedThere = [
      "devices/devices.json",
      "devices/home-cert.pem",
      "devices/home-key.pem",
      "integrations/google.json",
      "integrations/mcp.json",
      "integrations/secrets/google/secrets.json",
    ];
    const refusedByName = [
      "accounts/registry.json",
      "auth/claude.json",
      "decisions/kept.json",
      "forges/github.com/sign-in.json",
      "joined/home.json",
      `${PHONE_DOOR_FOLDER}/door.json`,
      "pi-agent/auth.json",
      "sign-in/ssh-key/id_ed25519",
      "task-channel/key.json",
      "web-sign-ins/docs.example.com.json",
    ].sort();

    await failedBeforeStop(old, to);
    const [first] = readdirSync(arriving);
    expect(await look()).toEqual({ mismatched: [], refusedThere, refusedByName });

    // The next move takes what the first left into its own folder, made after
    // every reader looked; the first move's folder keeps none of the sign-ins
    // and keys, so there each is asked by its name.
    await failedBeforeStop(old, to);
    const second = readdirSync(arriving).find((name) => name !== first) as string;
    const secondFiles = join(arriving, second, ARRIVING_FILES);
    expect(filesUnder(secondFiles)).toContain(join(secondFiles, "devices", "home-key.pem"));
    expect(await look()).toEqual({
      mismatched: [],
      refusedThere,
      refusedByName: [...refusedByName, ...refusedThere].sort(),
    });
    // The record's other files still copy there, as they do in the app data folder.
    for (const path of [
      "firstmate.db",
      "knowledge/concepts.json",
      "crewmates/task-1/sessions/one.jsonl",
    ])
      expect(await refused(workRun, join(secondFiles, ...path.split("/")))).toBe(false);
  });

  it("marks the sign-ins and keys in a move's record protected when the work run lists it", async () => {
    const old = oldHomeSignedIn();
    const to = destination();
    const workDir = join(to.homeData, "work");
    const reach = reachOf(
      protectedPlaces({ userData: to.homeData, home: to.homeDir, workDir }),
      to.homeDir,
    );
    await failedBeforeStop(old, to);
    const [moveId] = readdirSync(join(workDir, HOME_ARRIVING_DIR));
    const listing = await reach.answer("inf:files:list", [
      { path: join(workDir, HOME_ARRIVING_DIR, moveId as string, ARRIVING_FILES) },
    ]);
    expect(Object.fromEntries(listing.entries.map(({ name, kind }) => [name, kind]))).toMatchObject(
      {
        devices: "protected",
        integrations: "protected",
        crewmates: "folder",
        knowledge: "folder",
        "firstmate.db": "file",
      },
    );
  });
});
