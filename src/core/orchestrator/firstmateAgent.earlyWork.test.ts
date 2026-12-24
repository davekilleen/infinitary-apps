import { describe, expect, it, vi } from "vitest";
import { finish, note, noticeOf, retries } from "../../../tests/helpers/firstmateDeliveryHarness";
import {
  decodeContext,
  drained,
  fakeClockEachTest,
  notifyProse,
  setup,
  tick,
  toolsOf,
} from "../../../tests/helpers/firstmateHarness";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { CAPTAIN_TURN_REF } from "./firstmateAgent";
import { captainTurn } from "./wakes";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeClockEachTest();

/*
 * The captain's ask: the first mate may start work on any message it has
 * already read. In one recorded stretch the app refused seven starts naming
 * a message whose words it had served through open_work within the minute,
 * because the message still waited for its own step, and the work began 20
 * minutes later. A message whose words were never served stays refused, and
 * its answer stays with its own step, so nothing is answered twice.
 */
type Fixture = ReturnType<typeof setup>;

const WORDS = "the export button does nothing on the invoices page, please fix it";

/** A message whose words wait on the lane for a step of their own. */
function parkMessage(f: Fixture, id: string, words: string) {
  const ask = f.tasks.capture.openAsk({ id, text: words });
  new InboxStore(f.db).enqueue(
    FIRSTMATE_RECIPIENT,
    captainTurn(words, false, undefined, ask.id),
    CAPTAIN_TURN_REF,
    "captain",
  );
  return ask;
}

/** A step a crewmate's report woke, with one message parked while it runs. */
async function reportStep(options: Parameters<typeof setup>[0] = {}) {
  const f = setup({
    silent: true,
    ...options,
    seedTasks: [
      { id: "reporter", title: "Draft the release notes", status: "idle" },
      ...(options.seedTasks ?? []),
    ],
  });
  notifyProse(f.db, f.agent, "[fm-op] the release notes are drafted.", "crewmate-report");
  await drained(f.session, 1);
  parkMessage(f, "waiting", WORDS);
  return f;
}

async function run(f: Fixture, tool: string, params: Record<string, unknown>): Promise<string> {
  const result = await toolsOf(f.specs).get(tool)?.execute(`call-${tool}`, params);
  return (result?.content[0] as { text?: string } | undefined)?.text ?? "";
}

const fixExport = {
  title: "Fix the export button",
  goal: "The export button on the invoices page downloads the invoices.",
  user_words: WORDS,
  ask_id: "waiting",
};

/** The work a message is attached to, by title. */
const workOf = (f: Fixture, askId: string) =>
  f.tasks
    .list()
    .filter((task) => f.tasks.capture.asksFor(task.id).some((ask) => ask.id === askId))
    .map((task) => task.title);

describe("work on a message read before its own step", () => {
  it.each([
    ["spawn_crewmate", { ...fixExport }, "Fix the export button"],
    ["create_task", { ...fixExport }, "Fix the export button"],
    [
      "update_task",
      { task: "filed", start_now: true, ask_id: "waiting" },
      "Check every invoices button",
    ],
    [
      "steer_crewmate",
      { task_id: "reporter", message: "Also fix the export button.", ask_id: "waiting" },
      "Draft the release notes",
    ],
  ] as const)(
    "%s may name it once open_work served its words, and not before",
    async (tool, params, title) => {
      const f = await reportStep({
        seedTasks: [{ id: "filed", title: "Check every invoices button", status: "queued" }],
      });
      vi.spyOn(f.supervisor.steer, "steerCrewmate").mockResolvedValue("mid-turn");
      // The refusal says how to pass, and its way then passes.
      await expect(run(f, tool, { ...params })).rejects.toThrow(
        /a step has read.*open_work.*ask waiting/,
      );
      expect(workOf(f, "waiting")).toEqual([]);
      expect(await run(f, "open_work", { ask: "waiting" })).toContain(WORDS);
      await run(f, tool, { ...params });
      expect(workOf(f, "waiting")).toEqual([title]);
      await finish(f);
    },
  );

  it("starts it in a later step too, then tells the message's own step of that work, which files nothing again", async () => {
    const f = await reportStep();
    await run(f, "open_work", { ask: "waiting" });
    // A card choice takes the next step alone, so the message waits on.
    new InboxStore(f.db).enqueue(
      FIRSTMATE_RECIPIENT,
      {
        facts: {
          kind: "card-choice",
          to: "firstmate",
          source: "chrome",
          card: { id: "card-fm-notes", title: "Publish the release notes?" },
          choice: { id: "publish", label: "Publish" },
        },
      },
      CAPTAIN_TURN_REF,
      "captain",
    );
    await finish(f);
    await drained(f.session, 2);
    expect(f.session.prompts[1]).not.toContain(WORDS);
    await run(f, "spawn_crewmate", fixExport);
    const started = f.tasks.list().find((task) => task.title === fixExport.title);
    // Every list of what is open says so too, so no step between starts it again.
    const listed = decodeContext(f.agent.buildContextBlock()).open_asks as unknown as object[];
    expect(listed).toContainEqual(
      expect.objectContaining({
        ask_id: "waiting",
        running: [expect.stringContaining(fixExport.title)],
      }),
    );
    const overview = await run(f, "open_work", {});
    expect(JSON.parse(overview.slice(overview.indexOf("\n") + 1)).asks).toContainEqual(
      expect.objectContaining({
        ask_id: "waiting",
        work: [expect.objectContaining({ task_id: started?.id })],
      }),
    );
    await finish(f);

    await drained(f.session, 3);
    expect(f.session.prompts[2]).toContain(`[user]\n${WORDS}`);
    expect(decodeContext(f.session.prompts[2] ?? "").message_work).toMatchObject({
      messages: [{ ask_id: "waiting", state: "working", work: [{ task_id: started?.id }] }],
    });
    await finish(f, "Already on it.");
    expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
      turnState: "closed",
      delivery: "covered",
    });
    expect(workOf(f, "waiting")).toEqual([fixExport.title]);
    expect(f.tasks.list().filter((task) => task.kind === "question")).toEqual([]);
    expect(f.session.prompts).toHaveLength(3);
    expect(retries(f)).toEqual([]);
    expect(noticeOf(f)).toBeUndefined();
  });

  it("starts work on a message a failed step read, while its words wait to be served again", async () => {
    const f = setup({ silent: true });
    await f.agent.converse(WORDS);
    const id = f.tasks.capture.listAsks()[0]?.id ?? "";
    f.session.emitTurnFailed("mock provider exploded");
    f.session.resolveNextPrompt();
    await tick();
    notifyProse(f.db, f.agent, "[fm-op] the release notes are drafted.", "crewmate-report");
    await drained(f.session, 2);
    expect(f.session.prompts[1]).not.toContain(`[user]\n${WORDS}`);
    await run(f, "create_task", { ...fixExport, ask_id: id });
    expect(workOf(f, id)).toEqual([fixExport.title]);
    await finish(f);
    // The step that serves the words again is told of it.
    await drained(f.session, 3);
    expect(f.session.prompts[2]).toContain(`[user]\n${WORDS}`);
    expect(decodeContext(f.session.prompts[2] ?? "").message_work).toMatchObject({
      messages: [{ ask_id: id, work: [{ title: fixExport.title }] }],
    });
    await finish(f);
  });

  it("leaves the answer to the message's own step, which answers it once", async () => {
    const f = await reportStep();
    await run(f, "open_work", { ask: "waiting" });
    const answer = { ...note("export", "The export button works"), ask_id: "waiting" };
    await expect(run(f, "emit_card", answer)).rejects.toThrow(/its own step/);
    expect(f.supervisor.cards.snapshot()).toEqual([]);
    expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
      taskId: null,
      deliveryFacts: { entries: [] },
    });
    await finish(f);
    await drained(f.session, 2);
    await run(f, "emit_card", answer);
    await finish(f);
    expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
      turnState: "closed",
      delivery: "covered",
      deliveryFacts: { entries: [{ kind: "card", ref: "card-fm-export" }] },
    });
    expect(f.session.prompts).toHaveLength(2);
  });

  it("refuses work naming a read message beside an unread one, and attaches it to neither", async () => {
    const f = await reportStep();
    parkMessage(f, "unread", "and the print button too");
    await run(f, "open_work", { ask: "waiting" });
    await expect(
      run(f, "spawn_crewmate", { ...fixExport, ask_id: ["waiting", "unread"] }),
    ).rejects.toThrow(/ask unread/);
    expect(workOf(f, "waiting")).toEqual([]);
    expect(f.tasks.list().some((task) => task.title === fixExport.title)).toBe(false);
    await finish(f);
  });

  it("counts words an open_work list gave whole, and never ones it cut", async () => {
    const f = await reportStep();
    parkMessage(f, "long", `${WORDS}. ${"The page is the one with the filters. ".repeat(20)}`);
    await run(f, "open_work", {});
    await run(f, "create_task", fixExport);
    expect(workOf(f, "waiting")).toEqual([fixExport.title]);
    await expect(run(f, "create_task", { ...fixExport, ask_id: "long" })).rejects.toThrow(
      /ask long/,
    );
    await finish(f);
  });

  it("counts a message read in parts only once its last part was served", async () => {
    const f = await reportStep();
    parkMessage(f, "paged", `${WORDS}\n${"row 1 of the pasted log\n".repeat(3_000)}`);
    const first = await run(f, "open_work", { ask: "paged" });
    const next = first.match(/with next "([^"]+)"/)?.[1];
    expect(next).toBeDefined();
    await expect(run(f, "create_task", { ...fixExport, ask_id: "paged" })).rejects.toThrow(
      /ask paged/,
    );
    await run(f, "open_work", { next });
    await run(f, "create_task", { ...fixExport, ask_id: "paged" });
    expect(workOf(f, "paged")).toEqual([fixExport.title]);
    await finish(f);
  });
});
