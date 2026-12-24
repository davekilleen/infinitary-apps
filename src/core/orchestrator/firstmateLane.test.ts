import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import {
  drained,
  fakeClockEachTest,
  setup,
  tick,
  toolsOf,
} from "../../../tests/helpers/firstmateHarness";
import { FIRSTMATE_RECIPIENT, type InboxRow, InboxStore } from "../storage/inboxStore";
import { LANE_TURN_ROWS, LANE_WINDOW_ROWS, laneTurn } from "./firstmateLane";
import { captainTurn, captainTurnRef, type TypedWake } from "./wakes";

fakeClockEachTest();

/**
 * Which rows a first mate turn takes (docs/inbox.md, "Which rows a turn
 * takes"). Intent: the ask that an answer the crew has reported reaches the
 * captain within five minutes, by reading a report from the work of a
 * message that still waits ahead of the other crew reports, with the
 * captain's own rows still first and no report lost or left waiting without
 * limit. Over 7 days of one home's record, 30% of such reports waited more
 * than five minutes to be read, nine tenths of that behind full turns of 20
 * older rows.
 */

/** A crewmate's report as its wake carries it; `awaited` names the messages still waiting on it. */
function report(
  task: { id: string; title: string },
  excerpt: string,
  awaited?: string[],
): TypedWake {
  return {
    facts: {
      kind: "report",
      task,
      crewmate: "crewmate 3",
      excerpt,
      filed: [],
      cards: [],
      ...(awaited ? { awaited } : {}),
    },
  };
}

const ALPHA = { id: "t1", title: "Cut the batch alpha" };
const ALPHA_ANSWER = "Yes, updating gets the new alpha: the feed serves 0.9.4-alpha.2.";
const ALPHA_STARTED = "Started on the alpha question: reading the update feed now.";

/** Routine reports from other work, oldest first: what the lane holds on a busy day. */
const OTHERS = [
  [
    { id: "a01", title: "Fix the Windows overlay" },
    "The overlay fix is pushed; checks are running.",
  ],
  [{ id: "a02", title: "Sweep the stale branches" }, "Deleted 14 merged branches; 3 are left."],
  [{ id: "a03", title: "Reword the task board" }, "The board's words follow the language now."],
  [{ id: "a04", title: "Speed up the forge reads" }, "The sign-in file is read once per ask."],
  [
    { id: "a05", title: "Retry the emulator network" },
    "The emulator asks its home again on a drop.",
  ],
] as const;

/** More routine reports than one turn holds, oldest first. */
const SHARDS = Array.from({ length: LANE_TURN_ROWS + 2 }, (_, index) => ({
  task: { id: `b${index}`, title: `Check shard ${index}` },
  excerpt: `Shard ${index} of the unit suite passed.`,
}));

describe("laneTurn", () => {
  /** A lane of real rows: each wake goes through the inbox's own door and is read back as a drain reads it. */
  function lane() {
    const inbox = new InboxStore(freshDatabase());
    const add = (wake: TypedWake, ref: string): number => {
      const id = inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, "crewmate-report", ref);
      if (id === null) throw new Error("the wake was not queued");
      return id;
    };
    /** The captain's words, parked as the first mate parks a message it could not serve at once. */
    const park = (words: string): number =>
      inbox.enqueue(FIRSTMATE_RECIPIENT, captainTurn(words, false), captainTurnRef(), "captain");
    const due = (): InboxRow[] =>
      inbox.pending(FIRSTMATE_RECIPIENT, Date.now(), { limit: LANE_WINDOW_ROWS });
    return { add, park, due };
  }
  /** The reads as the lane makes them when no message waits on a requested answer. */
  const reads = {
    waitedOn: () => false,
    awaited: (row: InboxRow) => row.facts?.kind === "report" && row.facts.awaited !== undefined,
  };
  const ids = (rows: readonly InboxRow[]) => rows.map((row) => row.id);

  it("takes an awaited report and the older row about its task ahead of older reports", () => {
    const { add, due } = lane();
    add(report(OTHERS[0][0], OTHERS[0][1]), OTHERS[0][0].id);
    const started = add(report(ALPHA, ALPHA_STARTED), ALPHA.id);
    add(report(OTHERS[1][0], OTHERS[1][1]), OTHERS[1][0].id);
    add(report(OTHERS[2][0], OTHERS[2][1]), OTHERS[2][0].id);
    const answer = add(report(ALPHA, ALPHA_ANSWER, ["ask-alpha"]), ALPHA.id);

    const turn = laneTurn(due(), reads, false);

    // The task's own older report rides along, so its rows are read in order.
    expect(ids(turn.batch)).toEqual([started, answer]);
    expect(turn.passed).toBe(true);
  });

  it("takes the oldest rows after a turn that passed them, leaving a newer awaited report its place", () => {
    const { add, due } = lane();
    const older = SHARDS.map(({ task, excerpt }) => add(report(task, excerpt), task.id));
    add(report(ALPHA, ALPHA_ANSWER, ["ask-alpha"]), ALPHA.id);

    const turn = laneTurn(due(), reads, true);

    expect(ids(turn.batch)).toEqual(older.slice(0, LANE_TURN_ROWS));
    expect(turn.passed).toBe(false);
  });

  it("lets an awaited report ride with the rest when everything due makes a short turn", () => {
    const { add, due } = lane();
    const first = add(report(OTHERS[0][0], OTHERS[0][1]), OTHERS[0][0].id);
    const second = add(report(OTHERS[1][0], OTHERS[1][1]), OTHERS[1][0].id);
    const answer = add(report(ALPHA, ALPHA_ANSWER, ["ask-alpha"]), ALPHA.id);

    const turn = laneTurn(due(), reads, false);

    expect(ids(turn.batch)).toEqual([first, second, answer]);
    expect(turn.passed).toBe(false);
  });

  it("takes the captain's parked words from behind more reports than a turn holds, in a turn of that size", () => {
    const { add, park, due } = lane();
    const older = SHARDS.map(({ task, excerpt }) => add(report(task, excerpt), task.id));
    add(report(ALPHA, ALPHA_ANSWER, ["ask-alpha"]), ALPHA.id);
    const words = park("is the new alpha out yet?");

    const turn = laneTurn(due(), reads, false);

    expect(ids(turn.batch)).toEqual([...older.slice(0, LANE_TURN_ROWS - 1), words]);
    expect(turn.passed).toBe(false);
  });

  it("counts no row as passed when the awaited report is the oldest", () => {
    const { add, due } = lane();
    const answer = add(report(ALPHA, ALPHA_ANSWER, ["ask-alpha"]), ALPHA.id);
    for (const [task, excerpt] of OTHERS) add(report(task, excerpt), task.id);

    const turn = laneTurn(due(), reads, false);

    expect(ids(turn.batch)).toEqual([answer]);
    expect(turn.passed).toBe(false);
  });
});

describe("the first mate's lane", () => {
  type Fixture = ReturnType<typeof setup>;
  const finish = async (f: Fixture, text = "Noted.") => {
    f.session.emitTurnEnd(text);
    f.session.resolveNextPrompt();
    await tick();
  };
  const lane = (f: Fixture) => new InboxStore(f.db).allFor(FIRSTMATE_RECIPIENT);
  /**
   * The captain asked a question, the first mate passed it to a crewmate as
   * that task's work, and its turn is still running: what arrives now waits
   * on the lane.
   */
  async function asked() {
    const f = setup({
      silent: true,
      seedTasks: [{ ...ALPHA, status: "idle", sessionFile: "/tmp/t1.jsonl" }],
    });
    await f.agent.converse("will updating get the new alpha?");
    await toolsOf(f.specs).get("steer_crewmate")?.execute("s1", {
      task_id: ALPHA.id,
      message: "Find out whether updating gets the new alpha.",
      response_mode: "guidance-only",
    });
    const ask = f.tasks.capture.listAsks()[0];
    if (!ask) throw new Error("the captain's message was not saved");
    return { f, askId: ask.id };
  }

  it("reads a report its captain's message waits on in the next turn, then the older reports, losing none", async () => {
    const { f, askId } = await asked();
    for (const [task, excerpt] of OTHERS)
      f.agent.notifyOp(report(task, excerpt), "crewmate-report", task.id);
    f.agent.notifyOp(report(ALPHA, ALPHA_ANSWER, [askId]), "crewmate-report", ALPHA.id);

    await finish(f, "I'll answer you once it reports.");
    await drained(f.session, 2);
    expect(f.session.prompts[1]).toContain(ALPHA_ANSWER);
    for (const [, excerpt] of OTHERS) expect(f.session.prompts[1]).not.toContain(excerpt);

    await finish(f);
    await drained(f.session, 3);
    const at = OTHERS.map(([, excerpt]) => (f.session.prompts[2] as string).indexOf(excerpt));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));

    await finish(f);
    expect(f.session.prompts).toHaveLength(3);
    expect(lane(f)).toEqual([]);
  });

  it("leaves a report its place in line once its message has been answered", async () => {
    const { f, askId } = await asked();
    for (const [task, excerpt] of OTHERS)
      f.agent.notifyOp(report(task, excerpt), "crewmate-report", task.id);
    f.agent.notifyOp(report(ALPHA, ALPHA_ANSWER, [askId]), "crewmate-report", ALPHA.id);
    f.tasks.capture.markAnswered(askId, null);

    await finish(f, "I'll answer you once it reports.");
    await drained(f.session, 2);
    const prompt = f.session.prompts[1] as string;
    const last = prompt.indexOf(ALPHA_ANSWER);
    for (const [, excerpt] of OTHERS) {
      expect(prompt.indexOf(excerpt)).toBeGreaterThanOrEqual(0);
      expect(prompt.indexOf(excerpt)).toBeLessThan(last);
    }
  });

  it("takes the oldest reports after one turn of awaited reports, though another awaited report has come", async () => {
    const { f, askId } = await asked();
    for (const { task, excerpt } of SHARDS)
      f.agent.notifyOp(report(task, excerpt), "crewmate-report", task.id);
    f.agent.notifyOp(report(ALPHA, ALPHA_STARTED, [askId]), "crewmate-report", ALPHA.id);

    await finish(f, "I'll answer you once it reports.");
    await drained(f.session, 2);
    expect(f.session.prompts[1]).toContain(ALPHA_STARTED);
    expect(f.session.prompts[1]).not.toContain("Shard 0 of the unit suite passed.");
    f.agent.notifyOp(report(ALPHA, ALPHA_ANSWER, [askId]), "crewmate-report", ALPHA.id);

    // 22 older reports were passed once: this turn is theirs, a turn's worth of the oldest.
    await finish(f);
    await drained(f.session, 3);
    expect(f.session.prompts[2]).toContain("Shard 0 of the unit suite passed.");
    expect(f.session.prompts[2]).toContain("Shard 19 of the unit suite passed.");
    expect(f.session.prompts[2]).not.toContain("Shard 20 of the unit suite passed.");
    expect(f.session.prompts[2]).not.toContain(ALPHA_ANSWER);

    await finish(f);
    await drained(f.session, 4);
    expect(f.session.prompts[3]).toContain("Shard 21 of the unit suite passed.");
    expect(f.session.prompts[3]).toContain(ALPHA_ANSWER);

    await finish(f);
    expect(lane(f)).toEqual([]);
  });

  it("reads the captain's own click before a report their message waits on", async () => {
    const { f, askId } = await asked();
    for (const [task, excerpt] of OTHERS)
      f.agent.notifyOp(report(task, excerpt), "crewmate-report", task.id);
    f.agent.notifyOp(report(ALPHA, ALPHA_ANSWER, [askId]), "crewmate-report", ALPHA.id);
    const card = f.supervisor.addFirstmateCard({
      title: "The work is blocked",
      body: "<p>Retry the work or use an on demand model.</p>",
      actions: [
        { id: "retry", label: "Try again", default: true },
        { id: "premium", label: "Try an on demand model" },
      ],
    });
    f.supervisor.cardActions.act(card, "premium");

    await finish(f, "I'll answer you once it reports.");
    await drained(f.session, 2);
    expect(f.session.prompts[1]).toContain("Try an on demand model");
    expect(f.session.prompts[1]).not.toContain(ALPHA_ANSWER);

    await finish(f);
    await drained(f.session, 3);
    expect(f.session.prompts[2]).toContain(ALPHA_ANSWER);
    expect(f.session.prompts[2]).not.toContain(OTHERS[0][1]);
  });
});
