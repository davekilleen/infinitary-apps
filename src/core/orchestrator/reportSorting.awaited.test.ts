/**
 * The messages a report wake names as waiting on it (docs/inbox.md, "An
 * awaited report goes first"). Intent: the ask that an answer the crew has
 * reported reaches the captain within five minutes; the first mate's lane
 * can only read such a report ahead of the others when its wake says which
 * of the captain's messages still wait on its task. These cases send a
 * crewmate's report through the supervisor's own doors and read the wake the
 * first mate was handed.
 */

import { describe, expect, it } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  served,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";

fakeCrewTimersEachTest();

const QUESTION = "will updating get the new alpha?";
const ANSWER = "Yes, updating gets the new alpha: the feed serves 0.9.4-alpha.2.";
const HAND_BACK = "Tell the captain that updating gets the new alpha.";

/** A crewmate at work on a task, and the wake facts of each report it makes from here on. */
async function atWork() {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate);
  const { taskId } = await h.supervisor.intake.commission({
    title: "Find out whether updating gets the new alpha",
    intent: intentOf(QUESTION),
  });
  await tick();
  const spec = h.specs[0];
  if (!spec?.onReport) throw new Error("no crewmate doors");
  const reportNow = async () => {
    const before = h.opWakes.length;
    spec.onReport?.(ANSWER, "Updating gets the new alpha.", { needsFirstmate: HAND_BACK });
    await endTurn(crewmate, taskId);
    const [woke] = h.opWakes.slice(before);
    if (woke?.wake.facts.kind !== "report") throw new Error("the report woke nobody");
    return { facts: woke.wake.facts, line: woke.line };
  };
  /** The captain's message, saved and attached to the task as the first mate's own tool attaches it. */
  const message = (id: string) => {
    h.tasks.capture.openAsk({ id, text: QUESTION });
    h.tasks.capture.attachAsk(id, taskId, "tool:spawn_crewmate");
    h.tasks.capture.closeAsk(id, "closed");
  };
  return { h, taskId, reportNow, message };
}

describe("a report wake's awaited messages", () => {
  it("names the captain's message its task still owes an answer, and never in the wake's words", async () => {
    const { reportNow, message } = await atWork();
    message("ask-alpha-question");

    const { facts, line } = await reportNow();

    expect(facts.awaited).toEqual(["ask-alpha-question"]);
    expect(line).toContain(ANSWER);
    expect(line).not.toContain("ask-alpha-question");
    expect(served({ facts })).toBe(line);
  });

  it("keeps them in the sort's record, where the time from report to answer is read", async () => {
    const { h, reportNow, message } = await atWork();
    message("ask-alpha-question");

    await reportNow();

    expect(h.ledgerFacts.at(-1)).toMatchObject({ kind: "report", awaited: ["ask-alpha-question"] });
  });

  it("names none for work no message of the captain's waits on", async () => {
    const { reportNow } = await atWork();

    const { facts } = await reportNow();

    expect(facts).not.toHaveProperty("awaited");
  });

  it("names none once the captain has that message's answer", async () => {
    const { h, reportNow, message } = await atWork();
    message("ask-alpha-question");
    h.tasks.capture.markAnswered("ask-alpha-question", null);

    const { facts } = await reportNow();

    expect(facts).not.toHaveProperty("awaited");
  });
});
