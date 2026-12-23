import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { pickFrom, seededRandom } from "../../../tests/helpers/seededRandom";
import { KeptTaskRecords } from "../storage/keptTaskRecords";
import type { TaskEventActor } from "../storage/taskEventStore";
import type { TaskLinkType } from "../storage/taskLinkStore";
import type { TaskRecord } from "../storage/taskRecords";
import { seedTask } from "./seedTask";
import { TaskGraphRefusal } from "./taskGraph";
import { TaskService } from "./taskService";
import type { StartGo } from "./taskStarts";

/**
 * INF-15677 asks the idle ladder's minute step to stay cheap on a long
 * record; the pass reads ahead (`TaskService.readAhead`) for that, and must
 * still decide what it decided. The rule, checked over seeded random
 * records of real writes:
 *
 * Inside one pass, every fact the pass reads about a task - its links both
 * ways, the work waiting on it and the waits holding it, its live parts,
 * its latest stop line and the stops it implies, its first start go, and the task a crewmate
 * filed it from - is the same after any set of tasks was read ahead as a
 * read of that task alone, before and after a write made during the pass.
 *
 * The read of a task alone is a second service on the same record reading
 * outside any pass.
 */

const SEED = 15677;
const CASES = Number(process.env.READ_AHEAD_CASES ?? 80);

const TITLES = [
  "Fix the export retry",
  "Read secrets through the owner",
  "Trim the release checklist",
  "Move the upload behind one queue",
  "Announce the upload fix",
  "Measure the board's first paint",
  "Repair the batch's held merge",
  "Document the sign-in flow",
  "Check the Linux package",
  "Add the gauge's second reading",
];
const SEEDS = ["queued", "queued", "queued", "running", "idle", "completed", "cancelled"] as const;
const LINKS: TaskLinkType[] = ["blocks", "blocks", "discovered-from", "related", "replaced-by"];
const ACTORS: TaskEventActor[] = ["crewmate", "firstmate", "captain", "host"];
const GOES: StartGo[] = ["captain", "firstmate", "as-is"];

function record(seed: number) {
  const next = seededRandom(seed);
  const db = freshDatabase();
  let now = Date.UTC(2026, 11, 19, 9, 0, 0);
  const clock = () => (now += 1_000);
  // Built before any task, as a launch builds its service.
  const tasks = new TaskService({ db, strict: true, now: clock });
  const alone = new TaskService({ db, strict: true, now: clock });
  const ids: string[] = [];
  const count = 1 + Math.floor(next() * 10);
  for (let n = 0; n < count; n += 1) {
    const id = `t${n}`;
    const parent = ids.length > 0 && next() < 0.35 ? pickFrom(next, ids) : undefined;
    const status = pickFrom(next, SEEDS);
    seedTask(tasks, {
      id,
      title: pickFrom(next, TITLES),
      status,
      ...(parent && tasks.get(parent)?.status !== "dropped" ? { parentId: parent } : {}),
      ...(status === "queued" && next() < 0.6 ? { startPolicy: "on-request" as const } : {}),
    });
    ids.push(id);
  }
  const link = () => {
    const from = pickFrom(next, ids);
    const to = pickFrom(next, ids);
    try {
      tasks.graph.link(from, to, pickFrom(next, LINKS), pickFrom(next, ACTORS));
    } catch (refused) {
      // A self link or a wait that closes a loop is refused, as the app refuses it.
      if (!(refused instanceof TaskGraphRefusal)) throw refused;
    }
  };
  const moves: (() => void)[] = [
    link,
    () => {
      const id = pickFrom(next, ids);
      const task = tasks.get(id);
      if (task?.status !== "open" && task?.status !== "active") return;
      if (next() < 0.7) tasks.close(id, { status: "done", reason: "merged", actor: "host" });
      else tasks.close(id, { status: "dropped", reason: "cancelled", actor: "host" });
    },
    () => tasks.starts.declareCaptainStop(pickFrom(next, ids), pickFrom(next, ACTORS)),
    () =>
      tasks.starts.setQueued(pickFrom(next, ids), "unqueue-task", {
        actor: pickFrom(next, ACTORS),
      }),
    () =>
      tasks.starts.setQueued(pickFrom(next, ids), "unqueue-task", {
        actor: "crewmate",
        stop: {
          by: "crewmate",
          why: "It waits for the export fix.",
          until: "the export fix merges",
        },
      }),
    () =>
      tasks.starts.setQueued(pickFrom(next, ids), "queue-task", { actor: pickFrom(next, ACTORS) }),
    () => tasks.starts.leaveBacklog(pickFrom(next, ids), { actor: pickFrom(next, ACTORS) }),
    () =>
      tasks.starts.recordGo(
        pickFrom(next, ids),
        pickFrom(next, GOES),
        { text: "Started as it was." },
        false,
      ),
  ];
  const steps = Math.floor(next() * 4 * count);
  for (let n = 0; n < steps; n += 1) pickFrom(next, moves)();
  return { next, db, tasks, alone, ids, moves };
}

/** What the pass reads about one task, as plain data. */
function facts(service: TaskService, id: string) {
  const ids = (records: readonly TaskRecord[]) => records.map((task) => task.id);
  const task = service.get(id);
  return {
    linksTo: service.graph.linksTo(id),
    linksFrom: service.graph.linksFrom(id),
    liveWaiters: ids(service.graph.liveWaiters(id)),
    activeWaiters: ids(service.graph.activeWaiters(id)),
    blockers: ids(service.graph.blockers(id)),
    waitingOn: ids(service.graph.waitingOn(id)),
    liveBlocks: service.graph.liveBlocks(id).map(({ link, task: from }) => [link, from.id]),
    openChildren: ids(service.graph.openChildren(id)),
    latestStopAt: service.starts.latestStopAt(id),
    goAt: service.starts.goAt(id),
    stoppedByCaptain: task ? service.starts.stoppedByCaptain(task) : undefined,
    crewStop: task ? service.starts.crewStopOf(task) : undefined,
    filedFrom: service.crewFilingOrigin(id)?.id,
  };
}

describe("the minute pass's read-ahead", () => {
  it("answers every fact the pass reads as a read of each task alone, before and after a write in the pass", () => {
    let compared = 0;
    let writes = 0;
    /** How often each fact held something, so a record shape that never reaches one fails. */
    const reached = new Map<string, number>();
    for (let n = 0; n < CASES; n += 1) {
      const { next, db, tasks, alone, ids, moves } = record(SEED + n);
      // Another connection's commit empties the kept copy
      // (`KeptTaskRecords.current`), so in some cases the pass finds no kept
      // record and reads each one it needs. The read alone fills the same
      // kept copy, so it is emptied after that read.
      const emptied = next() < 0.5;
      // A task no row holds is asked about too.
      const asked = [...ids, "gone"];
      const check = (when: string) => {
        const expectations = asked.map((id) => [id, facts(alone, id)] as const);
        if (emptied) KeptTaskRecords.of(db).forgetAll();
        for (const [id, expected] of expectations) {
          expect(facts(tasks, id), `case ${SEED + n}, ${id}, ${when}`).toEqual(expected);
          compared += 1;
          for (const [fact, value] of Object.entries(expected))
            if (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false)
              reached.set(fact, (reached.get(fact) ?? 0) + 1);
        }
      };
      // Any set of tasks: the live ones, as the ladder asks, or any others.
      const some = () =>
        next() < 0.5 ? tasks.listLive().map((task) => task.id) : asked.filter(() => next() < 0.5);
      tasks.readProjection(() => {
        tasks.readAhead(some());
        check("read ahead");
        pickFrom(next, moves)();
        writes += 1;
        check("after a write in the pass");
        tasks.readAhead(some());
        check("read ahead again");
      });
    }
    expect(writes).toBe(CASES);
    for (const fact of Object.keys(facts(new TaskService({ db: freshDatabase() }), "gone")))
      expect(reached.get(fact) ?? 0, fact).toBeGreaterThan(0);
    console.info(
      JSON.stringify({
        intent: "INF-15677 read-ahead answers as a read alone",
        seed: SEED,
        cases: CASES,
        compared,
        reached: Object.fromEntries(reached),
      }),
    );
  });
});
