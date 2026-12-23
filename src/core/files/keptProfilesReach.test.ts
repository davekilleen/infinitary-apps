import { cpSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { USER_DATA_FOLDERS } from "@shared/userDataFolders";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { loadOrCreateHomeIdentity } from "../devices/identity";
import { handOverWork, madeSinceOf } from "../homeMove/handOver";
import { HandOverJournal } from "../homeMove/handOverJournal";
import { MOVED_AWAY_DIR } from "../homeMove/record";
import { openDatabase } from "../storage/db";
import { FileReach, FileRefusal, isProtectedFile, protectedPlaces } from "./fileReach";

/**
 * INF-15896: the files command refuses the kept browser profiles in an app
 * data folder, which hold the captain's website sign-ins, as it refuses the
 * work folder's Chromium folder they come from. A hand-over moves the work
 * service's kept profiles into the app data folder (`handOverWebSignIns`),
 * where a scratch hand-over let the command copy a kept Chrome profile's
 * cookies while INF-15884 was fixed (docs/files.md, "What is refused";
 * docs/task-browser.md, "Signed-in sites").
 *
 * A bounded check: every kept profile in an app data folder of every name
 * and flavor, and the real hand-over over every mix of which kept profiles
 * the work folder and the home hold.
 */

/** Each kept profile's folder, as docs/task-browser.md names it, with files Chromium keeps in it. */
const KEPT_PROFILES: Record<string, string[]> = {
  [join("Partitions", "task-browser-kept")]: [
    "Cookies",
    join("Local Storage", "leveldb", "000003.log"),
  ],
  "task-browser-chrome-kept": [join("Default", "Cookies"), join("Default", "Login Data")],
  "task-browser-edge-kept": [join("Default", "Cookies"), "Local State"],
};

const PROFILES = Object.keys(KEPT_PROFILES);

/** Where a kept profile is before a hand-over: in neither half, the work folder's Chromium folder, the app data folder, or both. */
const HELD_IN = ["neither", "work", "home", "both"] as const;
type HeldIn = (typeof HELD_IN)[number];

const MOVE = "move-1";

function write(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "kept bytes");
}

function profileFiles(folder: string, profile: string): string[] {
  return (KEPT_PROFILES[profile] ?? []).map((file) => join(folder, profile, file));
}

function reachOver(home: string, userData: string) {
  const places = protectedPlaces({ userData, home });
  const reach = new FileReach({
    home,
    protectedPlaces: places,
    stagingDir: join(scratchDir("infinitary-kept-profiles-staging-"), "set-aside"),
  });
  return { places, reach };
}

/**
 * Whether the files command refuses the file as one of the app's own
 * sign-ins or keys; one it refuses for another reason is not.
 */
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

/** Every file under `root`, by its device and inode, which a rename keeps. */
function filesUnder(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const facts = statSync(path);
        found.set(`${facts.dev}:${facts.ino}`, path);
      }
    }
  };
  walk(root);
  return found;
}

/** Every way to place each kept profile in `HELD_IN`. */
function everyMix(): Record<string, HeldIn>[] {
  let mixes: Record<string, HeldIn>[] = [{}];
  for (const profile of PROFILES)
    mixes = mixes.flatMap((mix) => HELD_IN.map((held) => ({ ...mix, [profile]: held })));
  return mixes;
}

describe("the files command and the kept browser profiles in an app data folder", () => {
  it("refuses every file in each kept profile in an app data folder of every name and flavor, and lists the profile as protected", async () => {
    const home = realpathSync(scratchDir("infinitary-kept-profiles-home-"));
    const support = join(home, "Library", "Application Support");
    const folders = Object.values(USER_DATA_FOLDERS).flatMap((flavors) => Object.values(flavors));
    const userData = join(support, USER_DATA_FOLDERS.inf.release);
    for (const folder of folders)
      for (const profile of PROFILES)
        for (const file of profileFiles(join(support, folder), profile)) write(file);
    const evidence = join(userData, "crewmates", "t0", "evidence", "after.png");
    write(evidence);
    const { places, reach } = reachOver(home, userData);

    const copied: string[] = [];
    let cases = 0;
    for (const folder of folders)
      for (const profile of PROFILES)
        for (const file of profileFiles(join(support, folder), profile)) {
          cases += 1;
          const why = [
            !(await refused(reach, file)) && "get",
            !(await isProtectedFile(file, places)) && "a card's files",
            !(await reach.closedToAnotherUser(file)) && "another user on this Mac",
          ].filter(Boolean);
          if (why.length) copied.push(`${relative(support, file)} by ${why.join(", ")}`);
        }
    expect(copied).toEqual([]);
    // Six files across the three kept profiles of each app data folder.
    expect(cases).toBe(folders.length * 6);

    for (const folder of folders) {
      const listing = await reach.answer("inf:files:list", [{ path: join(support, folder) }]);
      expect([folder, listing.entries]).toEqual([
        folder,
        [
          ...(folder === USER_DATA_FOLDERS.inf.release
            ? [expect.objectContaining({ name: "crewmates", kind: "folder" })]
            : []),
          expect.objectContaining({ name: "Partitions", kind: "folder" }),
          { name: "task-browser-chrome-kept", kind: "protected" },
          { name: "task-browser-edge-kept", kind: "protected" },
        ],
      ]);
      const partitions = await reach.answer("inf:files:list", [
        { path: join(support, folder, "Partitions") },
      ]);
      expect(partitions.entries).toEqual([{ name: "task-browser-kept", kind: "protected" }]);
    }
    // The crewmates' folders stay readable.
    expect(await refused(reach, evidence)).toBe(false);
  });

  it("refuses every kept profile file a hand-over moves out of the work folder, for every mix of what each half holds", async () => {
    // The first mate's record and its devices folder with the home's key, made once so the
    // cases share one migration, and copied into each case's data folder.
    const record = realpathSync(scratchDir("infinitary-kept-profiles-record-"));
    openDatabase(record).close();
    loadOrCreateHomeIdentity(join(record, "devices"));
    writeFileSync(join(record, "devices", "devices.json"), '{"devices":[]}\n');
    const copied: string[] = [];
    const moved: Record<string, string[]> = {};
    const expectedMoves: Record<string, string[]> = {};
    for (const mix of everyMix()) {
      const label = PROFILES.map((profile) => `${profile}: ${mix[profile]}`).join("; ");
      const root = realpathSync(scratchDir("infinitary-kept-profiles-handover-"));
      const homeData = join(root, "userData");
      const workDir = join(homeData, "work");
      const chromium = join(workDir, "chromium");
      cpSync(record, homeData, { recursive: true });
      // The work service's own install, which stays in its folder.
      mkdirSync(workDir, { recursive: true });
      writeFileSync(
        join(workDir, "installed.json"),
        '{"version":1,"service":null,"app":"app/1"}\n',
      );
      for (const profile of PROFILES) {
        const held = mix[profile];
        if (held === "work" || held === "both")
          for (const file of profileFiles(chromium, profile)) write(file);
        if (held === "home" || held === "both")
          for (const file of profileFiles(homeData, profile)) write(file);
      }
      if (PROFILES.some((profile) => mix[profile] === "work" || mix[profile] === "both"))
        write(join(workDir, "web-sign-ins", "docs.example.com.json"));
      const { places, reach } = reachOver(root, homeData);
      // The reach looked before the hand-over made the places it moves profiles to.
      await reach.answer("inf:files:list", [{ path: homeData }]);
      const before = new Map<string, string>();
      for (const [id, path] of filesUnder(workDir))
        if (await refused(reach, path)) before.set(id, path);

      await handOverWork({
        workDir,
        homeData,
        deviceId: "service-device",
        move: MOVE,
        journal: new HandOverJournal([], () => {}, madeSinceOf(homeData, MOVE)),
        log: () => {},
        now: () => 1_000,
      });

      const now = filesUnder(homeData);
      const movedHere = new Set<string>();
      for (const [id, was] of before) {
        const path = now.get(id);
        if (!path) {
          copied.push(`${label}: ${relative(homeData, was)} is gone`);
          continue;
        }
        const named = relative(homeData, path);
        // What a hand-over sets aside under moved-away/ is the moved-away check's.
        if (named.startsWith(`${MOVED_AWAY_DIR}${sep}`)) continue;
        for (const profile of PROFILES)
          if (
            was.startsWith(`${join(chromium, profile)}${sep}`) &&
            path.startsWith(`${join(homeData, profile)}${sep}`)
          )
            movedHere.add(profile);
        if (!(await refused(reach, path)) || !(await isProtectedFile(path, places)))
          copied.push(`${label}: ${relative(homeData, was)} -> ${named}`);
      }
      moved[label] = [...movedHere].sort();
      // The hand-over moves each kept profile the home lacks.
      expectedMoves[label] = PROFILES.filter((profile) => mix[profile] === "work").sort();
    }
    expect(copied).toEqual([]);
    expect(moved).toEqual(expectedMoves);
    expect(Object.keys(moved)).toHaveLength(64);
  }, 120_000);
});
