import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { USER_DATA_FOLDERS } from "@shared/userDataFolders";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FileReach, FileRefusal, isProtectedFile, protectedPlaces } from "./fileReach";

/**
 * INF-15926: the files command refuses the profile folder each browser of a
 * crewmate's gets under the organization's policy, which keeps the sites the
 * captain signs in to there after taking control until that browser stops,
 * as it refuses the kept profiles (docs/files.md, "What is refused";
 * docs/task-browser.md, "Under the organization's policy").
 *
 * A bounded check: every file a profile holds, for both installed browsers,
 * in an app data folder of every name and flavor and in the folder a
 * computer runs work from, made before or after the reach first looked, to
 * a copy, a card's files and another user on the Mac.
 */

/** The folder the browsers' own profiles are made in, as docs/task-browser.md names it. */
const FRESH_PROFILES = "task-browser-profiles";

const BROWSERS = ["chrome", "edge"] as const;

/** Each browser's profile is named `<browser>-<id>` by a random id. */
const PROFILE_IDS: Record<(typeof BROWSERS)[number], string> = {
  chrome: "64e3d250-266e-4f54-967a-33915313af04",
  edge: "b7a9c1d2-5e3f-4a6b-8c9d-0e1f2a3b4c5d",
};

/** When the browser made its profile: before the reach first looked, or after, as a browser opened later does. */
const MADE = ["before", "after"] as const;

const REFUSED_WORDS = "holds the app's own sign-ins or keys, which the files command never copies.";

/** The files Chrome keeps in a fresh profile, each written as Chrome writes it. */
const PROFILE_FILES: Record<string, (path: string) => void> = {
  [join("Default", "Cookies")]: (path) => {
    const db = new Database(path);
    db.exec(
      "create table cookies (host_key text, name text, encrypted_value blob, path text, expires_utc integer)",
    );
    db.prepare("insert into cookies values (?, ?, ?, ?, ?)").run(
      ".docs.example.com",
      "session",
      Buffer.from("v10 sealed session"),
      "/",
      13_400_000_000_000_000,
    );
    db.close();
  },
  [join("Default", "Login Data")]: (path) => {
    const db = new Database(path);
    db.exec("create table logins (origin_url text, username_value text, password_value blob)");
    db.close();
  },
  [join("Default", "Local Storage", "leveldb", "000003.log")]: (path) =>
    writeFileSync(path, "_https://docs.example.com\u0000\u0001draft-token"),
  "Local State": (path) => writeFileSync(path, '{"profile":{"info_cache":{"Default":{}}}}'),
};

function makeProfile(profile: string): string[] {
  return Object.entries(PROFILE_FILES).map(([name, write]) => {
    const path = join(profile, name);
    mkdirSync(dirname(path), { recursive: true });
    write(path);
    return path;
  });
}

function reachOver(home: string, places: string[]): FileReach {
  return new FileReach({
    home,
    protectedPlaces: places,
    stagingDir: join(scratchDir("infinitary-fresh-profiles-staging-"), "set-aside"),
  });
}

/** Whether a copy is refused as one of the app's own sign-ins or keys; a refusal for another reason is not. */
async function refused(reach: FileReach, path: string): Promise<boolean> {
  try {
    const copy = await reach.answer("inf:files:snapshot", [{ path }]);
    await reach.answer("inf:files:release", [{ id: copy.id }]);
    return false;
  } catch (error) {
    if (!(error instanceof FileRefusal)) throw error;
    return error.message.endsWith(REFUSED_WORDS);
  }
}

describe("the files command and the browsers' own profiles under the organization's policy", () => {
  it("refuses every file in each browser's own profile, in every app data folder and work folder, whenever it was made", async () => {
    const folders = Object.values(USER_DATA_FOLDERS).flatMap((flavors) => Object.values(flavors));
    /** Each way a crewmate still reached a profile. */
    const copied: string[] = [];
    let cases = 0;
    for (const made of MADE) {
      const home = realpathSync(scratchDir("infinitary-fresh-profiles-home-"));
      const support = join(home, "Library", "Application Support");
      const userData = join(support, USER_DATA_FOLDERS.inf.release);
      const outsideWork = join(home, "Work", "infinitary-work");
      const homePlaces = protectedPlaces({ userData, home });
      const workPlaces = protectedPlaces({ userData, home, workDir: outsideWork });
      const homeReach = reachOver(home, homePlaces);
      const workReach = reachOver(home, workPlaces);
      // Where each computer's browser host makes the folder: the home's app
      // data folder, and the chromium/ folder of a computer that runs work,
      // inside the app data folder or outside it (docs/helper.md, "Where it
      // keeps its data").
      const sides = [
        ...folders.map((folder) => ({
          at: join(support, folder),
          reach: homeReach,
          places: homePlaces,
        })),
        ...folders.map((folder) => ({
          at: join(support, folder, "work", "chromium"),
          reach: workReach,
          places: workPlaces,
        })),
        { at: join(outsideWork, "chromium"), reach: workReach, places: workPlaces },
      ];
      const evidence = join(userData, "crewmates", "t0", "evidence", "after.png");
      mkdirSync(dirname(evidence), { recursive: true });
      writeFileSync(evidence, "picture bytes");

      const makeAll = () =>
        sides.flatMap((side) =>
          BROWSERS.flatMap((browser) =>
            makeProfile(join(side.at, FRESH_PROFILES, `${browser}-${PROFILE_IDS[browser]}`)).map(
              (file) => ({ file, side }),
            ),
          ),
        );
      const look = async () => {
        for (const reach of [homeReach, workReach])
          await reach.answer("inf:files:list", [{ path: userData }]);
      };
      let files: ReturnType<typeof makeAll>;
      if (made === "before") {
        files = makeAll();
        await look();
      } else {
        // The app clears the folder as it starts; each browser makes its own once it opens.
        await look();
        files = makeAll();
      }

      for (const { file, side } of files) {
        cases += 1;
        const why = [
          !(await refused(side.reach, file)) && "get",
          !(await isProtectedFile(file, side.places)) && "a card's files",
          !(await side.reach.closedToAnotherUser(file)) && "another user on this Mac",
        ].filter(Boolean);
        if (why.length) copied.push(`made ${made}: ${relative(home, file)} by ${why.join(", ")}`);
      }

      for (const side of sides) {
        const folder = join(side.at, FRESH_PROFILES);
        const listed = await side.reach.answer("inf:files:list", [{ path: folder }]).then(
          () => true,
          (error: unknown) => !(error instanceof Error && error.message.endsWith(REFUSED_WORDS)),
        );
        if (listed) copied.push(`made ${made}: ${relative(home, folder)} by ls`);
        if (side.reach !== homeReach) continue;
        const { entries } = await homeReach.answer("inf:files:list", [{ path: side.at }]);
        if (!entries.some((entry) => entry.name === FRESH_PROFILES && entry.kind === "protected"))
          copied.push(`made ${made}: ${relative(home, folder)} not listed as protected`);
      }
      // The crewmates' folders stay readable.
      expect(await refused(homeReach, evidence)).toBe(false);
    }
    expect(copied).toEqual([]);
    // Four files in each of two browsers' profiles on each side: every app
    // data folder, its work folder, and one work folder outside them.
    expect(cases).toBe(MADE.length * (folders.length * 2 + 1) * 8);
  });
});
