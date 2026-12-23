import { randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  STANDBY_APPLY_ORDER,
  STANDBY_FULL_ORDER,
  STANDBY_LACKS_ORDER,
  type StandbyOrderChannel,
  standbyOrders,
} from "@shared/standby";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { loadOrCreateHomeIdentity, writePrivate } from "../devices/identity";
import { PACK_BYTES, sha256Of } from "../homeMove/packs";
import { listRecord } from "../homeMove/record";
import { type CopyFile, CopySender } from "../standby/copyPacks";
import { STANDBY_COPY, STANDBY_DIR, StandbyKeeper } from "../standby/keeper";
import { openDatabase } from "../storage/db";
import { FileReach, FileRefusal, isProtectedFile, protectedPlaces } from "./fileReach";

/**
 * INF-15971: the files command refuses the sign-ins and keys in the copy of
 * the first mate's record a computer that runs work keeps in its work
 * folder's `standby/`, as it refuses them in the app data folder; the
 * record's other files there stay copyable, as they are in the data folder
 * (docs/files.md, "What is refused").
 *
 * A bounded check: the home's own sender crosses a record holding the
 * home's key and an integration's settings to a real keeper, through every
 * disk state the keeper leaves - each file kept as a blob by its hash, a
 * large one part written between its pieces, the copy swapped in, a full
 * copy a restart stopped part built, a stop between the swap's two renames,
 * and an apply stopped after its redo file, each recovered at the next start.
 * At each state, every file under `standby/` is asked of the computer's
 * reach by its name and of a card's files beside it, and each refused one
 * also through a link; the reach first looked before the copy existed.
 */

/** Folders laid out as the home's data folder, as the keeper names them. */
const LAID_OUT = [STANDBY_COPY, "incoming", "copy-old"];
/** Where the keeper holds the record's files away from their places, refused whole. */
const UNPLACED = ["blobs", "redo.json"];
/** Where the copy stands and what the home told it, which hold no file of the record. */
const POSITIONS = ["state.json", "full.json", "home.json", "peers.json"];

const PROTECTED = "holds the app's own sign-ins or keys, which the files command never copies.";
const EMPTY = "is empty, so there is nothing to copy.";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** The home's data folder, holding a file in each of the record's own places the files command refuses there. */
function home() {
  const root = realpathSync(scratchDir("infinitary-kept-copy-home-"));
  const userData = join(root, "Library", "Application Support", "infinitary");
  openDatabase(userData).close();
  writeJson(join(userData, "knowledge", "concepts.json"), []);
  mkdirSync(join(userData, "crewmates", "t0", "evidence"), { recursive: true });
  writeFileSync(join(userData, "crewmates", "t0", "evidence", "after.png"), "png bytes");
  // Larger than one pack, so it crosses in pieces and its blob is part written between them.
  mkdirSync(join(userData, "attachments", "a1"), { recursive: true });
  writeFileSync(
    join(userData, "attachments", "a1", "photo.png"),
    Buffer.alloc(PACK_BYTES + 1, "photo bytes "),
  );
  loadOrCreateHomeIdentity(join(userData, "devices"));
  writeJson(join(userData, "devices", "devices.json"), { devices: [] });
  writeJson(join(userData, "devices", "standby-secrets.json"), { sealed: "bytes" });
  writeJson(join(userData, "integrations", "github", "keys.json"), { token: "first" });
  // The record's last place, so a full copy that stops at its file has laid out every other.
  writeJson(join(userData, "sign-in-again.json"), { providers: [] });
  const reach = new FileReach({
    home: root,
    protectedPlaces: protectedPlaces({ userData, home: root }),
    stagingDir: join(scratchDir("infinitary-kept-copy-home-staging-"), "set-aside"),
  });
  const answers = new Map<string, Promise<boolean>>();
  let listed: Promise<string[]> | undefined;
  return {
    userData,
    reach,
    /** The names a listing of this data folder marks protected, listed once. */
    marked(): Promise<string[]> {
      listed ??= marked(reach, userData);
      return listed;
    },
    /** Whether `get` refuses the record's file at `path` in this data folder, asked once. */
    refuses(path: string): Promise<boolean> {
      let answer = answers.get(path);
      if (!answer) {
        answer = refused(reach, join(userData, ...path.split("/")));
        answers.set(path, answer);
      }
      return answer;
    },
  };
}

type Home = ReturnType<typeof home>;

/**
 * A computer that runs work, its work folder in its app data folder as on
 * a Mac or a folder of its own as a Linux service keeps it, with a link to
 * its `standby/` made before there was one. Its reach is the work run's
 * (`helper/run.ts`); beside a work folder in the data folder, the
 * computer's own first mate's (`homeFiles.ts`) refuses the very same places.
 */
function computer(layout: "in its data folder" | "a folder of its own") {
  const root = realpathSync(scratchDir("infinitary-kept-copy-work-"));
  const workDir =
    layout === "in its data folder"
      ? join(root, "Library", "Application Support", "infinitary", "work")
      : join(root, "srv", "infinitary-work");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(root, "Documents"));
  const link = join(root, "Documents", "kept");
  symlinkSync(join(workDir, STANDBY_DIR), link);
  const places = protectedPlaces({ userData: dirname(workDir), home: root, workDir });
  return {
    root,
    workDir,
    link,
    places,
    reach: new FileReach({
      home: root,
      protectedPlaces: places,
      stagingDir: join(scratchDir("infinitary-kept-copy-staging-"), "set-aside"),
    }),
    keeper: new StandbyKeeper({ workDir, log: () => {} }),
  };
}

type Computer = ReturnType<typeof computer>;

/** The keeper as it starts again, finishing what a stop left half done. */
function restart(at: Computer): void {
  at.keeper = new StandbyKeeper({ workDir: at.workDir, log: () => {} });
}

function filesUnder(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

/**
 * Whether `get` refuses the file as a sign-in or key; one it copies is let
 * go. An empty file, such as the log SQLite leaves beside a database `get`
 * copied through its backup, is refused only for having nothing in it.
 */
async function refused(reach: FileReach, path: string): Promise<boolean> {
  try {
    const copy = await reach.snapshot(path);
    await reach.release(copy.id);
    return false;
  } catch (error) {
    if (error instanceof FileRefusal && error.message.endsWith(PROTECTED)) return true;
    if (error instanceof FileRefusal && error.message.endsWith(EMPTY)) return false;
    throw error;
  }
}

/** The names a listing marks protected. */
async function marked(reach: FileReach, folder: string): Promise<string[]> {
  const listing = await reach.list(folder);
  return listing.entries.filter((entry) => entry.kind === "protected").map((entry) => entry.name);
}

/**
 * Asks every file under `standby/` of the computer's reach and of a card's
 * files, and lists `standby/` and each folder laid out as the data folder;
 * each state it finds is added to `seen`. A file in a laid-out folder is
 * refused exactly when the home's data folder refuses the file at the same
 * place.
 */
async function lookOver(at: Computer, from: Home, seen: Set<string>): Promise<void> {
  const standby = join(at.workDir, STANDBY_DIR);
  for (const file of filesUnder(standby)) {
    const inStandby = relative(standby, file).split(sep);
    const [top = "", ...rest] = inStandby;
    let expected: boolean;
    if (LAID_OUT.includes(top)) {
      expected = await from.refuses(rest.join("/"));
      seen.add(top);
    } else if (UNPLACED.includes(top)) {
      expected = true;
      seen.add(file.endsWith(".part") ? `${top}, part written` : top);
    } else {
      // A file the keeper adds beside these is classed here before it ships.
      expect(POSITIONS).toContain(top);
      continue;
    }
    // Through the link only a refused file is asked: a file `get` copies is read whole each
    // time, the 4 MB photo and the database among them, and a link only matters for a refusal.
    const asked = {
      file: inStandby.join("/"),
      named: await refused(at.reach, file),
      ...(expected ? { throughLink: await refused(at.reach, join(at.link, ...inStandby)) } : {}),
      cardFiles: await isProtectedFile(file, at.places),
    };
    expect(asked).toEqual({
      file: inStandby.join("/"),
      named: expected,
      ...(expected ? { throughLink: true } : {}),
      cardFiles: expected,
    });
  }
  // Before the first file crosses, the copy has no folder yet.
  if (!existsSync(standby)) return;
  const present = readdirSync(standby);
  expect(await marked(at.reach, standby)).toEqual(
    present.filter((name) => UNPLACED.includes(name)).sort(),
  );
  for (const folder of present.filter((name) => LAID_OUT.includes(name))) {
    const names = readdirSync(join(standby, folder));
    expect(await marked(at.reach, join(standby, folder))).toEqual(
      (await from.marked()).filter((name) => names.includes(name)),
    );
  }
}

type Full = { stream: string; seq: number; at: number };

/**
 * The home's full copy as `StandbyStream` sends it: the copy names what it
 * lacks, the home's own sender crosses those files, and one full order
 * lays out the record. Every order crosses as JSON, one at a time; the copy
 * is looked over after each full order and, while `cross` is asked to look,
 * after each order that keeps a blob.
 */
function sendTo(at: Computer, look: () => Promise<void>) {
  let queue: Promise<unknown> = Promise.resolve();
  let looking = false;
  const ask = (channel: string, args: unknown): Promise<unknown> => {
    const turn = queue.then(async () => {
      const answer = await at.keeper.answer(
        channel as StandbyOrderChannel,
        JSON.parse(JSON.stringify(args)),
      );
      if (channel === STANDBY_FULL_ORDER || (looking && channel !== STANDBY_LACKS_ORDER))
        await look();
      return JSON.parse(JSON.stringify(answer));
    });
    queue = turn.catch(() => {});
    return turn;
  };
  const listed = (from: Home): CopyFile[] =>
    listRecord(from.userData, null).map((entry) => ({
      path: entry.path,
      abs: entry.abs,
      size: entry.size,
      sha256: sha256Of(readFileSync(entry.abs)),
      database: entry.database,
    }));
  return {
    async cross(from: Home, look: boolean): Promise<CopyFile[]> {
      looking = look;
      const files = listed(from);
      const { lacks } = standbyOrders[STANDBY_LACKS_ORDER].response.parse(
        await ask(STANDBY_LACKS_ORDER, [
          { files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) },
        ]),
      );
      const sender = new CopySender({
        ask,
        packs: true,
        dir: scratchDir("infinitary-kept-copy-sender-"),
        crossed: () => {},
        stopped: () => false,
      });
      for (const index of lacks) await sender.send(files[index] as CopyFile);
      await sender.finish();
      looking = false;
      return files;
    },
    async full(files: CopyFile[], full: Full, last: boolean) {
      return standbyOrders[STANDBY_FULL_ORDER].response.parse(
        await ask(STANDBY_FULL_ORDER, [
          {
            ...full,
            part: 0,
            last,
            files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
          },
        ]),
      );
    },
  };
}

describe.each(["in its data folder", "a folder of its own"] as const)(
  "the files command on a computer that keeps a copy of the record, its work folder %s",
  (layout) => {
    it("refuses the record's sign-ins and keys in every state the copy passes through, as the data folder does", async () => {
      const from = home();
      const at = computer(layout);
      const standby = join(at.workDir, STANDBY_DIR);
      if (layout === "in its data folder")
        expect(protectedPlaces({ userData: dirname(at.workDir), home: at.root })).toEqual(
          at.places,
        );
      // The reach looks once before the copy is kept, as one running since before it does.
      await at.reach.list(at.root);
      const seen = new Set<string>();
      const look = () => lookOver(at, from, seen);
      const send = sendTo(at, look);
      const stream = randomUUID();

      // A full copy crosses as blobs, the photo's part written between its pieces, and is swapped in.
      expect(
        await send.full(await send.cross(from, true), { stream, seq: 1, at: 1 }, true),
      ).toEqual({
        ok: true,
      });

      // The integration's settings and the last file change, and a full copy crosses again; a
      // restart then finds the last file's blob cut short, as a power cut leaves one, so the full
      // copy stops with every file before it laid out beside the copy.
      writeJson(join(from.userData, "integrations", "github", "keys.json"), { token: "second" });
      writeJson(join(from.userData, "sign-in-again.json"), { providers: [{ id: "x", name: "X" }] });
      const second = await send.cross(from, false);
      const last = second.at(-1) as CopyFile;
      expect(last.path).toBe("sign-in-again.json");
      truncateSync(join(standby, "blobs", last.sha256), 1);
      restart(at);
      expect(await send.full(second, { stream, seq: 2, at: 2 }, true)).toEqual({ ok: false });

      // Asked again, the full copy is laid out whole. The keeper's swap marks it in `full.json`,
      // then renames the copy aside and the full copy in; a stop between the two renames leaves
      // the copy it replaces beside it, which the next start swaps in.
      const again = await send.cross(from, false);
      expect(await send.full(again, { stream, seq: 2, at: 2 }, false)).toEqual({ ok: true });
      writePrivate(
        join(standby, "full.json"),
        `${JSON.stringify({ version: 1, stream, seq: 2, at: 2 })}\n`,
      );
      renameSync(join(standby, STANDBY_COPY), join(standby, "copy-old"));
      await look();
      restart(at);
      await look();
      expect(readdirSync(standby).sort()).toEqual([STANDBY_COPY, "state.json"]);

      // An apply writes its changes to `redo.json` before any file of the copy changes; a stop
      // there leaves the integration's new settings in it, which the next start applies.
      const settings = Buffer.from(`${JSON.stringify({ token: "third" }, null, 2)}\n`);
      const [apply] = standbyOrders[STANDBY_APPLY_ORDER].request.parse([
        {
          stream,
          from: 2,
          through: 3,
          at: 3,
          changes: [
            {
              kind: "file",
              seq: 3,
              at: 3,
              path: "integrations/github/keys.json",
              sha256: sha256Of(settings),
              size: settings.length,
              data: settings.toString("base64"),
            },
          ],
        },
      ]);
      writePrivate(join(standby, "redo.json"), `${JSON.stringify(apply)}\n`);
      await look();
      restart(at);
      await look();
      expect(
        readFileSync(join(standby, STANDBY_COPY, "integrations", "github", "keys.json")),
      ).toEqual(settings);

      // The goal names these two: the home's key and an integration's settings, refused in the
      // copy, while the record's other files there stay copyable.
      const copy = join(standby, STANDBY_COPY);
      expect({
        key: await refused(at.reach, join(copy, "devices", "home-key.pem")),
        settings: await refused(at.reach, join(copy, "integrations", "github", "keys.json")),
        knowledge: await refused(at.reach, join(copy, "knowledge", "concepts.json")),
      }).toEqual({ key: true, settings: true, knowledge: false });

      expect([...seen].sort()).toEqual(
        ["blobs", "blobs, part written", STANDBY_COPY, "copy-old", "incoming", "redo.json"].sort(),
      );
    });
  },
);
