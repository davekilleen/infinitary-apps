import { mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { PHONE_DOOR_FOLDER } from "@shared/phoneLink";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { loadOrCreateHomeIdentity, ownHomePin } from "../devices/identity";
import { finishHandOver, handOverWork, madeSinceOf } from "../homeMove/handOver";
import { HandOverJournal, type HandOverStep, undoHandOver } from "../homeMove/handOverJournal";
import { JoinCutShort, joinWorkHere } from "../homeMove/joinHere";
import { takeSignInsLeftHere } from "../homeMove/leavingSignIns";
import {
  HOME_ARRIVING_DIR,
  HOME_MOVING,
  MOVED_AWAY_DIR,
  restoreAside,
  setAsideRecord,
  WAY_BACK_KEY,
} from "../homeMove/record";
import { FRESH_PROFILES_FOLDER } from "../host";
import { STANDBY_DIR } from "../standby/keeper";
import { openDatabase } from "../storage/db";
import { FileReach, FileRefusal, isProtectedFile, protectedPlaces } from "./fileReach";

/**
 * INF-15884: the files command refuses the sign-ins and keys a hand-over or
 * a move sets aside under `moved-away/<move>/`, as it refuses them in their
 * own places, found after a scratch hand-over let it copy the work folder's
 * host sign-in from `moved-away/move-1/work/forges/`. The record and the
 * crewmates' folders set aside stay readable, as they are in their own
 * places (docs/files.md, "What is refused").
 *
 * A bounded check: each way the app sets files aside under `moved-away/`
 * runs, as the app runs it, over a computer holding a file in every place
 * the files command refuses in the app data folder and its work folder;
 * every file refused before that went under `moved-away/`, found by its
 * device and inode, which a rename keeps, is then refused there, by the
 * reach that already looked before the move was made and by the check a
 * card's files pass.
 */

const MOVE = "move-1";
const DEVICE = "service-device";
const CLAUDE = "anthropic-claude";
const CODEX = "openai-codex";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** An account row as `AccountVault` writes it (`AccountRecord`). */
function row(id: string, providerId: string, login: string) {
  return { id, providerId, kind: "oauth", label: login, enabled: true, createdAt: 1, login };
}

/**
 * One computer's data folder with the first mate's own record and the work
 * folder of the service beside it, each sign-in where its writer keeps it.
 */
function computer() {
  const root = realpathSync(scratchDir("infinitary-moved-away-reach-"));
  const homeData = join(root, "userData");
  const workDir = join(homeData, "work");
  // The first mate's record, which a move carries.
  openDatabase(homeData).close();
  writeFileSync(join(mkdirAt(homeData, "crewmates", "t0", "evidence"), "after.png"), "png bytes");
  writeJson(join(homeData, "knowledge", "concepts.json"), []);
  loadOrCreateHomeIdentity(join(homeData, "devices"));
  writeJson(join(homeData, "devices", "devices.json"), { devices: [] });
  writeJson(join(homeData, "devices", "standby-secrets.json"), { sealed: "bytes" });
  writeJson(join(homeData, ...WAY_BACK_KEY.split("/")), { key: "way back" });
  writeJson(join(homeData, "integrations", "github", "keys.json"), { token: "kept" });
  // The computer's own sign-ins, which stay with it.
  writeJson(join(homeData, "auth", "claude.json"), {});
  writeJson(join(homeData, "accounts", "registry.json"), {
    version: 1,
    accounts: [row("own-claude", CLAUDE, "builder@example.com")],
    pins: {},
  });
  writeJson(join(homeData, "accounts", CLAUDE, "own-claude", "kept.json"), {});
  writeJson(join(homeData, "forges", "github.com", "sign-in.json"), { from: "first mate" });
  writeFileSync(join(mkdirAt(homeData, "sign-in", "ssh-key"), "id_ed25519"), "key");
  writeJson(join(homeData, "sign-in", "host-trust.json"), {});
  writeJson(join(homeData, "web-sign-ins", "docs.example.com.json"), {});
  writeJson(join(homeData, "task-channel", "key.json"), {});
  writeJson(join(homeData, PHONE_DOOR_FOLDER, "door.json"), {});
  writeJson(join(homeData, "pi-agent", "auth.json"), {});
  writeJson(join(homeData, "joined", "home.json"), { grant: "the window's" });
  writeJson(join(homeData, "decisions", "kept.json"), {});
  // On Linux a run with no window keeps its display's key here; a start cut short leaves its part.
  writeFileSync(join(homeData, "display.auth"), "display key");
  writeFileSync(join(homeData, "display.auth.4242.part"), "display key");
  writeJson(join(homeData, "Partitions", "task-browser-kept", "Cookies.json"), {});
  writeJson(join(homeData, "task-browser-chrome-kept", "Default", "Cookies.json"), {});
  writeJson(join(homeData, "task-browser-edge-kept", "Default", "Cookies.json"), {});
  // Under the organization's policy a running browser's own installed browser profile.
  writeJson(
    join(
      homeData,
      FRESH_PROFILES_FOLDER,
      "chrome-64e3d250-266e-4f54-967a-33915313af04",
      "Local State",
    ),
    { profile: { info_cache: { Default: {} } } },
  );
  // The work service's folder.
  writeJson(join(workDir, "home.json"), { grant: "kept until the first mate starts" });
  writeJson(join(workDir, "installed.json"), { version: 1, service: null, app: "app/1" });
  writeJson(join(workDir, "app", "1", "launcher.json"), {});
  writeJson(join(workDir, "route.json"), {});
  writeJson(join(workDir, "accounts", "registry.json"), {
    version: 1,
    accounts: [row("svc-claude", CLAUDE, "builder@example.com"), row("svc-codex", CODEX, "b@x")],
    pins: { [CODEX]: "svc-codex" },
  });
  writeJson(join(workDir, "accounts", CLAUDE, "svc-claude", "kept.json"), {});
  writeJson(join(workDir, "accounts", CODEX, "svc-codex", "auth.json"), {});
  writeJson(join(workDir, "claude-login.json"), {});
  writeJson(join(workDir, "claude-accounts", "a1", "kept.json"), {});
  writeJson(join(workDir, "forges", "github.com", "sign-in.json"), { from: "service" });
  writeJson(join(workDir, "forges", "gitlab.com", "sign-in.json"), { from: "service" });
  writeJson(join(workDir, "pi-agent", "auth.json"), {});
  writeJson(join(workDir, "task-channel", "key.json"), {});
  writeFileSync(join(workDir, "display.auth"), "display key");
  writeFileSync(join(workDir, "display.auth.4243.part"), "display key");
  writeJson(join(workDir, "chromium", "task-browser-chrome-kept", "Cookies.json"), {});
  writeJson(join(workDir, "web-sign-ins", "mail.example.com.json"), {});
  // What an undone take of a leaving first mate's sign-ins found made again (`takeSignInsLeftHere`).
  writeJson(join(workDir, "sign-ins-made-since", "2-forges", "github.com", "sign-in.json"), {});
  const places = protectedPlaces({ userData: homeData, home: root });
  const reach = new FileReach({
    home: root,
    protectedPlaces: places,
    stagingDir: join(scratchDir("infinitary-moved-away-reach-staging-"), "set-aside"),
  });
  return { root, homeData, workDir, places, reach };
}

type Computer = ReturnType<typeof computer>;

function mkdirAt(...parts: string[]): string {
  const dir = join(...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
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

/**
 * Whether the files command refuses the file as one of the app's own
 * sign-ins or keys; one it refuses for another reason, such as an empty
 * file, is not.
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

/** The files the command refuses now, by their device and inode. */
async function refusedFiles(at: Computer): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const [id, path] of filesUnder(at.homeData))
    if (await refused(at.reach, path)) found.set(id, path);
  return found;
}

/**
 * Where each file refused before went under `moved-away/`, relative to the
 * data folder, and each of those the command copies now or a card's files
 * would take.
 */
async function setAside(at: Computer, before: Map<string, string>) {
  const now = filesUnder(at.homeData);
  const copied: string[] = [];
  const aside: string[] = [];
  for (const [id, was] of before) {
    const path = now.get(id);
    const named = path === undefined ? "" : relative(at.homeData, path);
    if (!path || !named.startsWith(`${MOVED_AWAY_DIR}${sep}`)) continue;
    aside.push(named.split(sep).join("/"));
    if (!(await refused(at.reach, path)) || !(await isProtectedFile(path, at.places)))
      copied.push(`${relative(at.homeData, was)} -> ${named}`);
  }
  return { copied, aside };
}

describe("the files command after something is set aside under moved-away", () => {
  it("holds a file in every place it refuses in the app data folder and its work folder", () => {
    const at = computer();
    const empty = at.places
      .filter((place) => place.startsWith(`${at.homeData}${sep}`))
      .filter((place) =>
        [MOVED_AWAY_DIR, join("work", HOME_ARRIVING_DIR)].every(
          (eachMove) => !relative(at.homeData, place).startsWith(eachMove),
        ),
      )
      // A hand-over leaves the work folder's kept copy of the record in place (`KEPT_IN_WORK`);
      // keptCopyReach.bounded.test.ts holds the record in its places through the real keeper.
      .filter((place) => !inside(place, join(at.workDir, STANDBY_DIR)))
      .filter((place) =>
        [...filesUnder(at.homeData).values()].every((file) => !inside(file, place)),
      );
    expect(empty.map((place) => relative(at.homeData, place))).toEqual([]);
  });

  it("refuses a set-aside place by its name before anything is read, as in its own place", async () => {
    const at = computer();
    // Nothing is set aside yet, and none of these files is there.
    const aside = join(at.homeData, MOVED_AWAY_DIR, MOVE, "work");
    const named = [
      join(at.workDir, "forges", "example.org", "sign-in.json"),
      join(aside, "forges", "example.org", "sign-in.json"),
      join(at.workDir, "display.auth.4244.part"),
      join(aside, "display.auth.4244.part"),
    ];
    const answers: [string, boolean][] = [];
    for (const path of named)
      answers.push([relative(at.homeData, path), await refused(at.reach, path)]);
    expect(answers).toEqual(named.map((path) => [relative(at.homeData, path), true]));
  });

  it("refuses every sign-in and key an arrive's set-aside and hand-over put there, and copies the record", async () => {
    const at = computer();
    const before = await refusedFiles(at);

    setAsideRecord(at.homeData, MOVE);
    const journal = new HandOverJournal([], () => {}, madeSinceOf(at.homeData, MOVE));
    await handOverWork({
      workDir: at.workDir,
      homeData: at.homeData,
      deviceId: DEVICE,
      move: MOVE,
      journal,
      log: () => {},
      now: () => 1_000,
    });
    finishHandOver(at.workDir, at.homeData, MOVE);

    const { copied, aside } = await setAside(at, before);
    expect(copied).toEqual([]);
    // The host sign-in this was found with, and the home's own key.
    expect(aside).toEqual(
      expect.arrayContaining([
        `${MOVED_AWAY_DIR}/${MOVE}/work/forges/github.com/sign-in.json`,
        `${MOVED_AWAY_DIR}/${MOVE}/devices/home-key.pem`,
      ]),
    );
    const listing = await at.reach.answer("inf:files:list", [
      { path: join(at.homeData, MOVED_AWAY_DIR, MOVE, "work") },
    ]);
    expect(listing.entries.find((entry) => entry.name === "forges")?.kind).toBe("protected");
    for (const record of ["firstmate.db", join("crewmates", "t0", "evidence", "after.png")])
      expect([
        record,
        await refused(at.reach, join(at.homeData, MOVED_AWAY_DIR, MOVE, record)),
      ]).toEqual([record, false]);
  });

  it("refuses the sign-ins the work half did not take once the first mate left", async () => {
    const at = computer();
    const before = await refusedFiles(at);

    // As the computer the first mate left sets its record aside (`ShellHome.homeMoved`).
    const record = setAsideRecord(at.homeData, MOVE, [HOME_MOVING, WAY_BACK_KEY]);
    const homeKey = ownHomePin(record);
    if (!homeKey) throw new Error("The set-aside home certificate does not read.");
    expect(takeSignInsLeftHere({ workDir: at.workDir, homeKey, log: () => {} }).kind).toBe("taken");

    const { copied, aside } = await setAside(at, before);
    expect(copied).toEqual([]);
    expect(aside).toEqual(
      expect.arrayContaining([
        `${MOVED_AWAY_DIR}/${MOVE}/sign-ins-left/forges/github.com/sign-in.json`,
        `${MOVED_AWAY_DIR}/${MOVE}/${WAY_BACK_KEY}`,
      ]),
    );
  });

  it("refuses what an undone move found made again where it put the record back", async () => {
    const at = computer();
    setAsideRecord(at.homeData, MOVE);
    // The record the move placed, with its own key and integrations, before the move is undone.
    loadOrCreateHomeIdentity(join(at.homeData, "devices"));
    writeJson(join(at.homeData, "integrations", "github", "keys.json"), { token: "placed" });
    const before = await refusedFiles(at);

    restoreAside(at.homeData, MOVE);

    const { copied, aside } = await setAside(at, before);
    expect(copied).toEqual([]);
    expect(aside).toEqual(
      expect.arrayContaining([`${MOVED_AWAY_DIR}/${MOVE}/made-since/devices/home-key.pem`]),
    );
  });

  it("refuses what an undone hand-over found made again where it put a sign-in back", async () => {
    const at = computer();
    const journal = new HandOverJournal([], () => {}, madeSinceOf(at.homeData, MOVE));
    await handOverWork({
      workDir: at.workDir,
      homeData: at.homeData,
      deviceId: DEVICE,
      move: MOVE,
      journal,
      log: () => {},
      now: () => 1_000,
    });
    // The service signed in to a host again before the hand-over was taken back.
    writeJson(join(at.workDir, "forges", "github.com", "sign-in.json"), { from: "again" });
    const before = await refusedFiles(at);

    expect(undoHandOver(journal.steps, madeSinceOf(at.homeData, MOVE), () => {})).toEqual([]);

    const { copied, aside } = await setAside(at, before);
    expect(copied).toEqual([]);
    expect(aside.some((path) => path.endsWith("forges/github.com/sign-in.json"))).toBe(true);
  });

  it("refuses the record's device files a join keeps for its undo", async () => {
    const at = computer();
    const before = new Map(
      [...(await refusedFiles(at)).values()].map((path) => [relative(at.homeData, path), path]),
    );
    let cut = false;
    await expect(
      joinWorkHere({
        homeData: at.homeData,
        version: "0.9.0",
        service: null,
        findService: () => DEVICE,
        log: () => {},
        now: () => 1_000,
        // The app ends at the hand-over's first move, once the record's copies are kept.
        beforeStep: (_index: number, step: HandOverStep) => {
          if (step.kind !== "rename") return;
          cut = true;
          throw new JoinCutShort();
        },
      }),
    ).rejects.toThrow(JoinCutShort);
    expect(cut).toBe(true);

    const away = join(at.homeData, MOVED_AWAY_DIR);
    const copies = [...filesUnder(away).values()];
    const kept = copies.filter((copy) => before.has(keptAs(away, copy)));
    expect(kept.map((copy) => keptAs(away, copy).split(sep).join("/"))).toEqual(
      expect.arrayContaining(["devices/home-key.pem"]),
    );
    const copied: string[] = [];
    for (const copy of kept)
      if (!(await refused(at.reach, copy)) || !(await isProtectedFile(copy, at.places)))
        copied.push(relative(at.homeData, copy));
    expect(copied).toEqual([]);
  });
});

/** Whether `path` is `place` or inside it. */
function inside(path: string, place: string): boolean {
  return path === place || path.startsWith(`${place}${sep}`);
}

/**
 * The place in the data folder a join's copy under `moved-away/` was kept
 * from: the copy's path after its join's folder and the hand-over's folder
 * of the record before it.
 */
function keptAs(away: string, copy: string): string {
  return relative(away, copy).split(sep).slice(3).join(sep);
}
