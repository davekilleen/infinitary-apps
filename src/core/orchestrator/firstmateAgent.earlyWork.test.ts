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
import { SEAT_COMMAND_TOOL_NAME } from "../axi/seatCommands";
import type { ModelRuntime } from "../pi/modelRuntime";
import { parseAnswerPage } from "../session/answerPages";
import { CardStore } from "../storage/cardStore";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { CAPTAIN_TURN_REF } from "./firstmateAgent";
import { captainTurn, renderWake } from "./wakes";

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
async function reportStep(options: Parameters<typeof setup>[0] = {}, local = false) {
  const f = setup({
    silent: true,
    ...options,
    seedTasks: [
      { id: "reporter", title: "Draft the release notes", status: "idle" },
      ...(options.seedTasks ?? []),
    ],
  });
  if (local)
    await f.agent.setLocalOrchestrator({
      model: { provider: "local", id: "invoice-fixture" },
      runtime: {} as ModelRuntime,
      host: "localhost",
      source: "setting",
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

async function readOpenWork(f: Fixture, params: Record<string, unknown>) {
  const result = await run(f, "open_work", params);
  f.session.emit({ type: "request_started" });
  return result;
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
      { task_id: "invoices", message: "Also fix the export button.", ask_id: "waiting" },
      "Review the invoices page",
    ],
  ] as const)(
    "%s may name it once open_work served its words, and not before",
    async (tool, params, title) => {
      const f = await reportStep({
        seedTasks: [
          { id: "filed", title: "Check every invoices button", status: "queued" },
          {
            id: "invoices",
            title: "Review the invoices page",
            status: "queued",
            startPolicy: "when-ready",
            blockedBy: ["reporter"],
          },
        ],
      });
      // The refusal says how to pass, and its way then passes.
      await expect(run(f, tool, { ...params })).rejects.toThrow(
        /a step has read.*open_work.*ask waiting/,
      );
      expect(workOf(f, "waiting")).toEqual([]);
      expect(await readOpenWork(f, { ask: "waiting" })).toContain(WORDS);
      await run(f, tool, { ...params });
      if (tool === "update_task") {
        await vi.waitFor(() => expect(f.tasks.get("filed")?.status).toBe("active"));
      }
      if (tool === "steer_crewmate") {
        const lane = new InboxStore(f.db).allFor("invoices");
        expect(lane.map((row) => renderWake(row))).toContainEqual(
          expect.stringContaining("Also fix the export button."),
        );
      }
      expect(workOf(f, "waiting")).toEqual([title]);
      await finish(f);
    },
  );

  it("starts it in a later step too, then tells the message's own step of that work, which files nothing again", async () => {
    const f = await reportStep();
    await readOpenWork(f, { ask: "waiting" });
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
    const overview = await readOpenWork(f, {});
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
    await readOpenWork(f, { ask: "waiting" });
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
    await readOpenWork(f, { ask: "waiting" });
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
    await readOpenWork(f, {});
    await run(f, "create_task", fixExport);
    expect(workOf(f, "waiting")).toEqual([fixExport.title]);
    await expect(run(f, "create_task", { ...fixExport, ask_id: "long" })).rejects.toThrow(
      /ask long/,
    );
    await finish(f);
  });

  it("requires delivery of the middle and last parts in order", async () => {
    const f = await reportStep();
    const params = { ...fixExport, ask_id: "paged" };
    parkMessage(f, "paged", `${WORDS}\n${"row 1 of the pasted log\n".repeat(5_000)}`);
    const cursor = (text: string) => {
      const next = text.match(/with next "([^"]+)"/)?.[1];
      if (!next) throw new Error("Expected another page of the pasted log");
      return next;
    };
    const first = await readOpenWork(f, { ask: "paged" });
    const middleCursor = cursor(first);
    const middle = await readOpenWork(f, { next: middleCursor });
    await expect(run(f, "create_task", params)).rejects.toThrow(/ask paged/);
    const last = await run(f, "open_work", { next: cursor(middle) });
    expect(last).toContain("part 3 of 3");
    await expect(run(f, "create_task", params)).rejects.toThrow(/ask paged/);
    f.session.emit({ type: "request_started" });
    await run(f, "create_task", params);
    expect(workOf(f, "paged")).toEqual([fixExport.title]);
    await finish(f);
  });

  it("does not count the last part if the intervening part was never delivered", async () => {
    const f = await reportStep();
    const params = { ...fixExport, ask_id: "paged" };
    parkMessage(f, "paged", `${WORDS}\n${"row 1 of the pasted log\n".repeat(5_000)}`);
    const first = await readOpenWork(f, { ask: "paged" });
    const next = first.match(/with next "([^"]+)"/)?.[1] ?? "";
    const data = JSON.parse(Buffer.from(next, "base64url").toString("utf8"));
    const last = Buffer.from(JSON.stringify({ ...data, at: data.at * 2 })).toString("base64url");
    expect(await readOpenWork(f, { next: last })).toContain("part 3 of 3");
    await expect(run(f, "create_task", params)).rejects.toThrow(/ask paged/);
    await readOpenWork(f, { next });
    await run(f, "create_task", params);
    expect(workOf(f, "paged")).toEqual([fixExport.title]);
    await finish(f);
  });

  it("waits for a command batch's answer before using a read from it", async () => {
    const f = await reportStep({ appToolCommands: () => true });
    const command = (line: string) => run(f, SEAT_COMMAND_TOOL_NAME, { command: line });
    const create = `infinitary-task-axi create --title '${fixExport.title}' --goal '${fixExport.goal}' --user-words '${WORDS}' --ask-id waiting`;
    const read = "infinitary-task-axi open-work --ask 'waiting'";
    expect(await command(`${read}; ${create}`)).toContain("this one waits for its own step");
    expect(workOf(f, "waiting")).toEqual([]);
    await expect(command(create)).rejects.toThrow(read);
    f.session.emitTurnEnd("");
    f.session.emit({ type: "request_started", resultsUnread: true });
    await expect(command(create)).rejects.toThrow(read);
    f.session.emit({ type: "request_started" });
    await command(create);
    expect(workOf(f, "waiting")).toEqual([fixExport.title]);
    await finish(f);
  });

  it("keeps the read blocked until all of an outer command answer is delivered", async () => {
    const f = await reportStep({ appToolCommands: () => true, toolAnswerWhole: 500 });
    parkMessage(f, "detailed", `${WORDS} ${"The page is the one with the filters. ".repeat(50)}`);
    const read = await run(f, SEAT_COMMAND_TOOL_NAME, {
      command: "infinitary-task-axi open-work --ask detailed",
    });
    const page = parseAnswerPage(read);
    if (!page || page.pageOffsets.length < 2) throw new Error("Expected several outer pages");
    const create = `infinitary-task-axi create --title '${fixExport.title}' --goal '${fixExport.goal}' --user-words '${WORDS}' --ask-id detailed`;
    f.session.emit({ type: "request_started" });
    const readPage = (offset: number) => run(f, "read_more", { answer: page.answer, offset });
    await readPage(page.pageOffsets.at(-1) ?? 0);
    f.session.emit({ type: "request_started" });
    await expect(run(f, SEAT_COMMAND_TOOL_NAME, { command: create })).rejects.toThrow(
      /--ask 'detailed'/,
    );
    for (const offset of page.pageOffsets.slice(0, -1)) await readPage(offset);
    f.session.emit({ type: "request_started" });
    await run(f, SEAT_COMMAND_TOOL_NAME, { command: create });
    expect(workOf(f, "detailed")).toEqual([fixExport.title]);
    await finish(f);
  });

  it("does not let start_now authorize an earlier-dispatched task mutation", async () => {
    const f = await reportStep({
      seedTasks: [{ id: "filed", title: "Check every invoices button", status: "queued" }],
    });
    await readOpenWork(f, { ask: "waiting" });
    const request = {
      task: "filed",
      ask_id: "waiting",
      drop: true,
      reason: "Use the replacement.",
    };
    await expect(run(f, "update_task", request)).rejects.toThrow(/its own step/);
    await expect(run(f, "update_task", { ...request, start_now: true })).rejects.toThrow(
      /its own step/,
    );
    expect(f.tasks.get("filed")?.closedAt).toBeNull();
    expect(workOf(f, "waiting")).toEqual([]);
    await finish(f);
  });

  it.each(["crew response", "command answer"] as const)(
    "reads a %s without adopting the message whose own input is backed off",
    async (source) => {
      const f = await reportStep();
      const inbox = new InboxStore(f.db);
      const [parked] = inbox.allOfKind("captain-turn");
      if (!parked) throw new Error("Expected the parked invoices message");
      inbox.markDelivered([parked.id]);
      inbox.releaseAfterProviderFailure([parked.id]);
      await readOpenWork(f, { ask: "waiting" });
      const words = "The invoice export falls through without starting a download.";
      if (source === "crew response") {
        const target = await run(f, "create_task", { ...fixExport, start_policy: "on-request" });
        expect(target).toContain(fixExport.title);
        const task = f.tasks.list().find((row) => row.title === fixExport.title);
        if (!task) throw new Error("Expected the filed export task");
        const { request } = inbox.requestResponse(task.id, "What did the export button do?");
        f.tasks.capture.tieRequest("waiting", task.id, request.id);
        inbox.submitResponse(
          { requestId: request.id, responseId: "invoice-result", status: "answered" },
          { task: task.id, session: null },
          words,
        );
      } else {
        inbox.enqueue(
          FIRSTMATE_RECIPIENT,
          {
            facts: {
              kind: "command-answered",
              key: "invoice-export",
              command: "infinitary-task-axi tasks",
              given: '{"text":"invoice export"}',
              asks: ["waiting"],
              outcome: "answered",
              answer: words,
            },
          },
          "command-answered",
          "agent",
        );
      }
      f.session.emitTurnFailed("Temporary provider failure while reading the release notes");
      f.session.resolveNextPrompt();
      await tick();
      await drained(f.session, 2);
      expect(f.session.prompts[1]).toContain(words);
      expect(f.session.prompts[1]).not.toContain(WORDS);
      const card = {
        ...note("invoice-export-answer", "Invoice export findings"),
        ask_id: "waiting",
      };
      await expect(run(f, "emit_card", card)).rejects.toThrow(/its own step/);
      await finish(f);
      expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
        turnState: "open",
        answeredAt: null,
      });
      const cards = new CardStore(f.db);
      expect(cards.get(`card-fm-${card.id}`)).toBeUndefined();
      await drained(f.session, 3);
      expect(f.session.prompts[2]).toContain(WORDS);
      await run(f, "emit_card", card);
      await finish(f);
      expect(cards.get(`card-fm-${card.id}`)?.title).toBe(card.title);
      expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
        turnState: "closed",
        delivery: "covered",
      });
    },
  );

  it.each(
    (["tracked reply", "ordinary reply", "shared revision", "author revision"] as const).flatMap(
      (route) => (["explicit", "default"] as const).map((routing) => ({ route, routing })),
    ),
  )(
    "keeps an early steer's $route from answering its parked card message ($routing routing)",
    async ({ route, routing }) => {
      const f = await reportStep({
        seedTasks: [
          {
            id: "invoices",
            title: "Review the invoices page",
            status: "queued",
            startPolicy: "when-ready",
            blockedBy: ["reporter"],
          },
        ],
      });
      const card = {
        title: "Invoice export",
        body: "<p>The export review is ready.</p>",
        actions: [],
      };
      const cardId =
        route === "author revision"
          ? f.supervisor.cards.emitCrewmateCard("invoices", { ...card, id: "export" }, "Invoices")
          : f.supervisor.addFirstmateCard({ ...card, actions: [{ id: "keep", label: "Keep it" }] });
      if (route === "author revision")
        f.supervisor.cards.closeOut({ kind: "crewmate", taskId: "invoices" }, "idle");
      const cards = new CardStore(f.db);
      const question = "What happens when you press Export?";
      const line = f.supervisor.cards.addMessage(cardId, "captain", question);
      f.tasks.capture.openAsk({
        id: "invoice-reply",
        text: question,
        typedUnder: { cardId, line: line.id },
      });
      const inbox = new InboxStore(f.db);
      inbox.enqueue(
        FIRSTMATE_RECIPIENT,
        captainTurn(question, false, undefined, "invoice-reply"),
        CAPTAIN_TURN_REF,
        "captain",
      );
      expect(await readOpenWork(f, { ask: "invoice-reply" })).toContain(question);
      await run(f, "steer_crewmate", {
        task_id: "invoices",
        message: "Check what pressing Export does.",
        ask_id: "invoice-reply",
        ...(routing === "explicit"
          ? { response_context: { card_id: cardId, captain_message_id: line.id } }
          : {}),
      });
      const [request] = inbox.pendingResponses("invoices");
      if (!request) throw new Error("Expected the early steer to ask for a response");
      if (routing === "explicit")
        expect(request.card).toMatchObject({ id: cardId, messageId: line.id });
      else expect(request.card).toBeNull();
      const response = {
        requestId: request.id,
        responseId: "invoice-export-result",
        status: "answered" as const,
      };
      const text = "The export button does not start a download.";
      const caller = { actor: "crewmate", taskId: "invoices" } as const;
      if (route !== "tracked reply") {
        const saved = inbox.submitResponse(response, { task: "invoices", session: null }, text);
        expect(saved.text).toBe(text);
      }
      const revision = {
        ...card,
        body: "<p>The export review found a missing download.</p>",
        reply: text,
      };
      const beforeBody = cards.get(cardId)?.body;
      if (route === "author revision") {
        expect(() =>
          f.supervisor.cards.emitCrewmateCard(
            "invoices",
            {
              ...revision,
              id: "export",
              answersMessage: line.id,
            },
            "Invoices",
          ),
        ).toThrow(/Send the findings/);
      } else {
        const reply =
          route === "shared revision"
            ? f.supervisor.cards.contribute(
                caller,
                { ...revision, id: cardId },
                {
                  expectedRevision: f.supervisor.cards.cardRead(cardId)?.revision,
                  answersMessage: line.id,
                },
              )
            : f.supervisor.cards.replyAs(caller, {
                cardId,
                answersMessage: line.id,
                text,
                ...(route === "tracked reply" ? { response } : {}),
              });
        expect(reply).toMatchObject({
          effect: "refused",
          refusal: expect.stringContaining("Send the findings"),
        });
      }
      expect(cards.messages(cardId).map((message) => message.id)).toEqual([line.id]);
      expect(cards.get(cardId)?.body).toBe(beforeBody);
      if (route === "tracked reply") {
        expect(inbox.savedResponse(response.responseId)).toBeUndefined();
        expect(inbox.submitResponse(response, { task: "invoices", session: null }, text).text).toBe(
          text,
        );
      }
      expect(cards.answerTo(cardId, line.id)).toBeUndefined();
      if (route === "ordinary reply") {
        const other = f.supervisor.cards.addMessage(cardId, "captain", "Which page did you test?");
        const allowed = f.supervisor.cards.replyAs(caller, {
          cardId,
          answersMessage: other.id,
          text: "I tested the invoices page.",
        });
        expect(allowed.answered).toBe(other.id);
        expect(cards.answerTo(cardId, other.id)?.text).toBe("I tested the invoices page.");
      }
      await finish(f);
    },
  );

  it("tells a new live turn about earlier work on the parked message that rides with it", async () => {
    const f = await reportStep();
    const inbox = new InboxStore(f.db);
    const [parked] = inbox.allOfKind("captain-turn");
    if (!parked) throw new Error("Expected the parked invoices message");
    inbox.markDelivered([parked.id]);
    inbox.releaseAfterProviderFailure([parked.id]);
    await readOpenWork(f, { ask: "waiting" });
    await run(f, "create_task", { ...fixExport, start_policy: "on-request" });
    const task = f.tasks.list().find((row) => row.title === fixExport.title);
    if (!task) throw new Error("Expected the previously filed export work");
    f.session.emitTurnFailed("Temporary provider failure while reading the release notes");
    f.session.resolveNextPrompt();
    await tick();
    inbox.retryNow(FIRSTMATE_RECIPIENT);
    const live = "Also check the invoice totals.";
    await f.agent.converse(live);
    await drained(f.session, 2);
    const prompt = f.session.prompts[1] ?? "";
    expect(prompt).toContain(`[user]\n${WORDS}`);
    expect(prompt).toContain(`[user]\n${live}`);
    expect(decodeContext(prompt).message_work).toMatchObject({
      note: expect.stringContaining("start none of the listed work again"),
      messages: [{ ask_id: "waiting", work: [{ task_id: task.id }] }],
    });
    await finish(f);
  });

  it.each([true, false])(
    "uses only a complete result retained through Pi overflow recovery (retained: %s)",
    async (retained) => {
      const f = await reportStep();
      const result = await run(f, "open_work", { ask: "waiting" });
      expect(result).toContain(WORDS);
      f.session.emit({ type: "request_started", resultsUnread: true });
      f.session.emit({
        type: "context_compacted",
        turn: "goes-on",
        retry: true,
        retainsToolResult: (tool, text) => retained && tool === "open_work" && text === result,
      });
      await expect(run(f, "create_task", fixExport)).rejects.toThrow(/its own step/);
      f.session.emit({ type: "request_started" });
      if (!retained) {
        await expect(run(f, "create_task", fixExport)).rejects.toThrow(/its own step/);
        await readOpenWork(f, { ask: "waiting" });
      }
      await run(f, "create_task", fixExport);
      expect(workOf(f, "waiting")).toEqual([fixExport.title]);
      await finish(f);
    },
  );

  it.each(["working", "dropped", "none"] as const)(
    "local turn distinguishes current coverage from no answer (earlier work: %s)",
    async (earlier) => {
      const f = await reportStep({}, true);
      await readOpenWork(f, { ask: "waiting" });
      if (earlier !== "none") {
        await run(f, "create_task", { ...fixExport, start_policy: "on-request" });
        if (earlier === "dropped") {
          const task = f.tasks.list().find((row) => row.title === fixExport.title);
          if (!task) throw new Error("Expected the filed export task");
          f.tasks.close(task.id, { status: "dropped", reason: "discarded", actor: "host" });
        }
      }
      await finish(f);
      await drained(f.session, 2);
      expect(f.session.prompts[1]).toContain(`[user]\n${WORDS}`);
      await finish(f, "");
      await vi.waitFor(() => expect(f.turns).toHaveLength(2));
      const failure = new CardStore(f.db).get("card-fm-turn-failure");
      if (earlier === "working") expect(failure).toBeUndefined();
      else
        expect(failure?.body).toContain("finished without showing an answer or taking an action");
      if (earlier === "working") {
        expect(f.tasks.capture.getAsk("waiting")).toMatchObject({
          turnState: "closed",
          delivery: "covered",
        });
        expect(f.session.prompts).toHaveLength(2);
        expect(workOf(f, "waiting")).toEqual([fixExport.title]);
      }
    },
  );
});
