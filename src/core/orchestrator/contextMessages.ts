import type { Card } from "@shared/cards";
import { cutText } from "@shared/textCut";
import { seatTool } from "../axi/appToolWords";
import type { AskRecord } from "../storage/askStore";
import { TaskService } from "../tasks/taskService";
import type { AskEnding, AskThread } from "./askEnding";
import type { ContextRow } from "./contextDelivery";
import type { OpenAskRows } from "./contextReadAhead";
import { askLine, asksInTurn, IN_TURN, type OpenWorkHost, stateWords } from "./openWork";

type TaskTitle = (task: { id: string; title: string }) => string;

/** The open messages the context block lists, newest first; open_work reads them all. */
export const OPEN_ASKS_LISTED = 12;
/** The tasks one message's `message_work` row lists; `tasks` reads the rest. */
const MESSAGE_WORK_LISTED = 6;

/**
 * What an earlier step already did for the parked messages this input
 * serves: work named for one before its own step, or done by a step that
 * failed and put its words back. The words arrive as if new, so without
 * this the step that answers them could start the same work again.
 */
export function messageWork(
  ending: AskEnding,
  askIds: readonly string[],
  taskTitle: TaskTitle,
): Record<string, unknown> | undefined {
  const messages = askIds.flatMap((id) => {
    const thread = ending.thread(id);
    if (!thread) return [];
    const state = ending.state(thread);
    const work = ending.listedWork(thread);
    if (work.length === 0 && state.kind === "missing") return [];
    return [
      {
        ask_id: id,
        state: stateWords(state),
        ...(work.length > 0
          ? {
              work: work.slice(0, MESSAGE_WORK_LISTED).map((task) => ({
                task: task.key || task.id,
                task_id: task.id,
                status: TaskService.isClosed(task)
                  ? (task.closedReason ?? task.status)
                  : task.status,
                title: taskTitle({ id: task.id, title: cutText(task.title, 80) }),
              })),
            }
          : {}),
        ...(work.length > MESSAGE_WORK_LISTED ? { more: work.length - MESSAGE_WORK_LISTED } : {}),
      },
    ];
  });
  if (messages.length === 0) return undefined;
  return {
    // i18n-exempt: the first mate's context note, served only to its model
    note: "An earlier step of yours already acted on these messages, which this input serves. Do only what is still left: start none of the listed work again, and show no second answer beside a card already up.",
    messages,
  };
}

/**
 * The captain's messages that have not ended on an answer they accepted
 * (INF-1610, docs/task-capture.md "How a message ends"), newest first and
 * bounded (`OPEN_ASKS_LISTED`): so "what is still open?" needs no
 * crewmate, one row per message by its id. A message the notice answered stays listed while its notice
 * is up. Answered ones are read through the tasks tool. After a fold every
 * one is listed, as its line in the context that carries lines: the summary
 * may have lost the older ones' words too.
 */
export function openAskRows({
  stage,
  all,
  openWork,
  ending,
  tasks,
  taskTitle,
}: {
  stage: readonly Card[];
  all: boolean;
  openWork: OpenWorkHost | undefined;
  ending: AskEnding;
  tasks: TaskService;
  taskTitle: TaskTitle;
}): OpenAskRows {
  const capture = tasks.capture;
  const shown = new Set(stage.map((card) => card.id));
  const row = (ask: AskRecord, state: string, running: string[] = []) => ({
    ask_id: ask.id,
    sent: new Date(ask.at).toISOString(),
    state,
    ...(running.length > 0 ? { running } : {}),
  });
  let open = 0;
  const rows: ContextRow[] = [];
  try {
    const unended = capture.openThreadAsks();
    const found: { ask: AskRecord; state?: string }[] = [
      ...asksInTurn(
        tasks,
        unended.map((ask) => ({ ask })),
      ).map((ask) => ({ ask, state: IN_TURN })),
      ...unended.map((ask) => ({ ask })),
      ...capture
        .listAsksByDelivery("unresolved")
        .filter((ask) => ask.followed && ask.noticeCardId && shown.has(ask.noticeCardId))
        .map((ask) => ({
          ask,
          // i18n-exempt: state in the first mate model's open-message context
          state: `unanswered: the app's notice ${ask.noticeCardId} is up`,
        })),
    ].sort((a, b) => b.ask.at - a.ask.at);
    // The three readings above are taken apart, and a delivered row id must
    // name one row, so the first reading of each message stands.
    const unique = new Map<string, { ask: AskRecord; state?: string }>();
    for (const entry of found) if (!unique.has(entry.ask.id)) unique.set(entry.ask.id, entry);
    open = unique.size;
    const listed = all ? [...unique.values()] : [...unique.values()].slice(0, OPEN_ASKS_LISTED);
    // A thread is every task its message caused, so only the listed ones are
    // walked, once: walking all 126 open messages on a record the captain's
    // size took a third of a context's time (INF-17270). A context that
    // lists them all has them read ahead of its turn (`ContextReadAhead`).
    const threads = new Map(
      ending
        .threadsFor(
          listed.flatMap(({ ask, state }) =>
            state === undefined || state === IN_TURN ? [ask] : [],
          ),
        )
        .map((thread) => [thread.ask.id, thread] as const),
    );
    for (const { ask, state } of listed) {
      const thread = threads.get(ask.id);
      const value =
        state === undefined && thread
          ? row(ask, ...threadWords(ending, thread, taskTitle))
          : state === IN_TURN
            ? row(ask, IN_TURN, thread ? threadWords(ending, thread, taskTitle)[1] : [])
            : row(ask, state ?? IN_TURN);
      rows.push({
        id: ask.id,
        value,
        ...(openWork
          ? {
              line: askLine(
                openWork,
                ask,
                state === undefined && thread ? thread : (state ?? IN_TURN),
              ),
            }
          : {}),
      });
    }
  } catch (caught) {
    console.warn("[firstmate] the open messages could not be read:", caught);
    return { rows: [] };
  }
  if (rows.length === 0) return { rows: [] };
  const more = open - rows.length;
  return {
    // i18n-exempt: the first mate's context note, served only to its model
    note: `open_asks lists the captain's messages not yet answered on a card they accepted, one per row by ask_id, ${
      all
        ? "every one, newest first; open_ask_lines gives how each one's words begin. A row leaves when its message ends."
        : `at most the newest ${OPEN_ASKS_LISTED}, by when each was sent; their words are in your conversation. A row leaves when its message ends or newer ones push it past the listed few.`
    } Each ends on its own accepted answering card; two messages about one task can end on the same card. ${seatTool("open_work")} reads every one, with its words.`,
    // i18n-exempt: count wording in the first mate model's open-message context
    ...(more > 0 ? { unlisted: `${more} more, older, are not listed.` } : {}),
    rows,
  };
}

/** Where a message's thread stands, in the row's words, and its work still running. */
function threadWords(
  ending: AskEnding,
  thread: AskThread,
  taskTitle: TaskTitle,
): [state: string, running: string[]] {
  const state = ending.state(thread);
  const live = ending.listedWork(thread).filter((task) => !TaskService.isClosed(task));
  // i18n-exempt: state words in the first mate model's open-message context
  return [
    state.kind === "working"
      ? "working"
      : state.kind === "waiting"
        ? `waiting on the captain: card ${state.cardId}`
        : state.kind === "accepted"
          ? "answer accepted"
          : "no answer yet",
    live
      .slice(0, 4)
      .map(
        (task) =>
          `${task.key || task.id}: ${taskTitle({ id: task.id, title: cutText(task.title, 80) })}`,
      ),
  ];
}
