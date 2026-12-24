import { frameServedInput, type ServedSegmentInput } from "@shared/servedFrame";
import { withSeatWords } from "../axi/appToolWords";
import type { CaptainInputPlace } from "../devices/captainPlaces";
import { classifyInboxBatch } from "../knowledge/origin";
import type { SelfSourceFacts } from "../selfSource/resolve";
import type { ModelSession } from "../session/session";
import { FIRSTMATE_RECIPIENT, type InboxRow, WAKE_COALESCE_MS } from "../storage/inboxStore";
import type { AnswerDeliveryCheck } from "./answerDeliveryCheck";
import type { ServedInput } from "./decisionCapture";
import type { FirstmateAgentOptions } from "./firstmateAgentOptions";
import type { FirstmateContext } from "./firstmateContext";
import type { FirstmatePictures } from "./firstmatePictures";
import type { FirstmateSeat } from "./firstmateSeat";
import type { FirstmateTurn } from "./firstmateTurn";
import {
  FIRSTMATE_CAPTAIN_THINKING_LEVEL,
  FIRSTMATE_OPERATIONAL_THINKING_LEVEL,
  type FirstmateThinkingLevel,
} from "./seat";
import type { TakeBacks } from "./takeBack";
import { turnOriginOf } from "./turnOrigins";
import { type HeldRead, heldReadOf } from "./turnSources";
import { aboutCardIdFromRef, drainWakes, leadingFirst } from "./wakes";

/**
 * One served turn in the frame (R2): the context block, then each inbox
 * row as a wake - or, for a parked captain turn, as the captain's words -
 * then the live captain words when there are any. Each segment carries its
 * row's stamped origin and remembers the row it came from. A row with no
 * origin is served as a wake of origin `agent`, the least trusted. Here,
 * and only here on this lane, a row's envelope becomes prose: the one
 * drain (`drainWakes`), which a crewmate's lane serves through too.
 */
export function servedTurn(
  context: string,
  rows: InboxRow[],
  user?: ServedSegmentInput,
): ServedInput {
  const segments: ServedSegmentInput[] = [{ kind: "context", body: context }];
  const sources: ServedInput["rows"] = [undefined];
  for (const wake of drainWakes(leadingFirst(rows))) {
    const origin = wake.origin ?? "agent";
    const body = wake.body;
    segments.push(
      origin === "captain" ? { kind: "user", body, origin } : { kind: "wake", body, origin },
    );
    sources.push({ id: wake.id, ref: wake.ref });
  }
  if (user) {
    segments.push(user);
    sources.push(undefined);
  }
  return { framed: frameServedInput(segments), rows: sources };
}

/** The most rows one first mate turn takes from its lane. */
export const LANE_TURN_ROWS = 20;

/**
 * How far down its lane a drain reads. The rows a turn takes first can stand
 * anywhere in it, so the drain reads past the one turn it serves; a row
 * further down than this waits, in order, until the lane is shorter.
 */
export const LANE_WINDOW_ROWS = 200;

/**
 * The most rows that still make a short turn. A turn this small ends soon
 * enough that an awaited report rides it with the rest; past it the report
 * gets a turn ahead of them.
 */
export const SMALL_TURN_ROWS = 3;

/** What the lane's choice of a turn reads about a row; the saved record answers each. */
export type LaneReads = {
  /** An answer a captain's message waits on (`AnswerDeliveryCheck.waitingOn`). */
  waitedOn(row: InboxRow): boolean;
  /** A report from the work of a captain's message that still waits for its answer (`awaitedBy`). */
  awaited(row: InboxRow): boolean;
};

/**
 * The rows one turn takes from the lane's due rows, oldest first
 * (docs/inbox.md, "Which rows a turn takes"). In order:
 *
 * 1. A captain's card click, alone: no operational report can borrow its
 *    authority.
 * 2. The answer-delivery retry, alone: a typed wake of its own, never
 *    batched with anything and never carried on a captain's turn.
 * 3. Parked captain words, with the oldest other rows the turn still has
 *    room for; answers a message waits on are left out, as a live captain
 *    turn leaves them.
 * 4. An answer a captain's message waits on, alone: the turn that reads it
 *    reads that message alone, so nothing else in it counts toward it
 *    (docs/task-capture.md "Waiting for an answer").
 * 5. Awaited reports, with every other row about their tasks so no row is
 *    read before an older one about the same task - unless `passed`, or
 *    everything due fits a short turn.
 * 6. The oldest rows a turn holds.
 *
 * `passed` says a turn of rule 5 left older rows waiting and no turn has
 * taken the oldest rows since; the answer carries it forward. Only rule 5 is
 * rationed by it: its rows are the only ones the crew can keep sending,
 * while rules 1 to 4 each answer one act of the captain's.
 */
export function laneTurn(
  due: readonly InboxRow[],
  reads: LaneReads,
  passed: boolean,
): { batch: InboxRow[]; retry: boolean; passed: boolean } {
  const choice = due.find((row) => row.origin === "captain" && row.facts?.kind === "card-choice");
  if (choice) return { batch: [choice], retry: false, passed };
  const retry = due.find((row) => row.facts?.kind === "answer-missing");
  if (retry) return { batch: [retry], retry: true, passed };
  const head = due.slice(0, LANE_TURN_ROWS);
  const words = due.filter((row) => row.origin === "captain").slice(0, LANE_TURN_ROWS);
  if (words.length > 0) {
    const others = head
      .filter((row) => row.origin !== "captain" && !reads.waitedOn(row))
      .slice(0, LANE_TURN_ROWS - words.length);
    const taken = new Set([...words, ...others]);
    return {
      batch: due.filter((row) => taken.has(row)),
      retry: false,
      passed: others.length > 0 ? false : passed,
    };
  }
  const answer = due.find((row) => reads.waitedOn(row));
  if (answer) return { batch: [answer], retry: false, passed };
  if (passed || due.length <= SMALL_TURN_ROWS) return { batch: head, retry: false, passed: false };
  const awaited = new Set(due.filter((row) => reads.awaited(row)));
  const tasks = new Set([...awaited].flatMap((row) => (row.ref === null ? [] : [row.ref])));
  const batch = due
    .filter((row) => awaited.has(row) || (row.ref !== null && tasks.has(row.ref)))
    .slice(0, LANE_TURN_ROWS);
  const newest = batch.at(-1);
  if (!newest) return { batch: head, retry: false, passed: false };
  const taken = new Set(batch);
  return {
    batch,
    retry: false,
    passed: due.some((row) => row.id < newest.id && !taken.has(row)),
  };
}

/** What the lane borrows from the agent, which runs every turn it serves. */
export type FirstmateLaneHost = {
  options: FirstmateAgentOptions;
  now(): number;
  disposed(): boolean;
  running(): boolean;
  turn: FirstmateTurn;
  seat: FirstmateSeat;
  context: FirstmateContext;
  delivery: AnswerDeliveryCheck;
  takeBacks: TakeBacks;
  pictures: FirstmatePictures;
  announceLimitCut(): void;
  runTurn(
    session: ModelSession,
    input: ServedInput,
    thinkingLevel: FirstmateThinkingLevel,
    images?: Array<{ mimeType: string; data: string }>,
    inboxRows?: { id: number; attempts: number }[],
  ): Promise<void>;
  /** The coalescing re-poke drains through the agent's own `drainInbox`, as every other drain does. */
  drain(): Promise<void>;
  /**
   * The app's own source facts (`./sourceFactsRead`): for a drain holding
   * the captain's rows, the newest read's while its stamp holds, as a
   * live captain message takes; otherwise a walk under the current stamp.
   */
  sourceFacts(forCaptain: boolean): Promise<SelfSourceFacts | undefined>;
};

/**
 * The first mate's inbox lane (docs/inbox.md): when its queued wakes drain,
 * which of them one turn takes, and how that batch is framed for the model.
 * It never runs a turn: the agent does, and lends it what it needs
 * (`FirstmateLaneHost`).
 */
export class FirstmateLane {
  private directionsBlocked = false;
  /**
   * The coalescing window's re-poke timer (WI-13): armed while the first
   * pending wake waits out `WAKE_COALESCE_MS` for its siblings, so a lone
   * operational wake still drains without waiting for the next tick. Unref'd
   * so it never keeps the process alive; the clock, not this timer, decides
   * drainability, so a replay coalesces from its own clock alone.
   */
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly coalesceMs: number;
  /**
   * A turn of awaited reports left older rows waiting, and no turn has taken
   * the oldest rows since (`laneTurn`): until one does, awaited reports get
   * no turn ahead, so no row waits behind more than one such turn. Kept in
   * memory: after a restart the first turn may pass older rows once more.
   */
  private passed = false;
  /**
   * The source each served row is once read, by inbox row, with the origin
   * a task filed from it keeps (INF-2326).
   */
  servedSources = new Map<number, HeldRead>();

  constructor(private readonly host: FirstmateLaneHost) {
    this.coalesceMs = host.options.coalesceMs ?? WAKE_COALESCE_MS;
  }

  /**
   * Deliver queued [fm-op] messages when the session is idle. Streaming
   * turns are never interrupted; agent-end triggers the next drain, and the
   * supervisor's shared tick pokes so retries happen even in a quiet app.
   * Rows are marked in-flight at hand-off and acknowledged only when the
   * consuming turn ends without error (runTurn), so a failed turn or a quit
   * re-presents the batch instead of losing it.
   *
   * The wake diet (WI-13): the first pending wake waits `WAKE_COALESCE_MS`
   * for its siblings, then everything pending drains as ONE turn - so a burst
   * of crew reports or escalations is one interruption, not one each. The
   * window is anchored to the oldest pending row's `createdAt` and read from
   * the clock, so a stranded row from a past session (long aged) drains at
   * once and a replay's frozen clock coalesces identically. The first mate's
   * text names the app's tools in its own seat's words, whatever call chain
   * drains it.
   */
  drainInbox(): Promise<void> {
    return withSeatWords(
      () => this.host.seat.commands,
      () => this.drainInWords(),
    );
  }

  private async drainInWords(): Promise<void> {
    if (this.host.disposed() || this.host.running()) return;
    const now = this.host.now();
    const rows = this.host.options.inbox.pending(FIRSTMATE_RECIPIENT, now, {
      limit: LANE_WINDOW_ROWS,
    });
    const oldest = rows[0];
    if (!oldest) return;
    const waited = now - oldest.createdAt;
    // A captain's words never wait out the window, nor does the one retry
    // for a message nothing took effect after, an answer a message of his
    // waits on, how his setup click or the add his click began came out,
    // an Update panel or Look for space to free press, or a Start held for
    // this turn. A queued task's directions can still batch.
    const waiting = rows.some(
      (row) =>
        row.origin === "captain" ||
        row.facts?.kind === "answer-missing" ||
        this.host.delivery.waitingOn(row).length > 0 ||
        row.facts?.kind === "project-setup" ||
        row.facts?.kind === "device-add" ||
        row.facts?.kind === "terminal-step" ||
        row.facts?.kind === "panel-update-asked" ||
        row.facts?.kind === "move-space-asked" ||
        (row.facts?.kind === "captain-start" && row.facts.move === "start") ||
        (row.facts?.kind === "firstmate-task-handed" && row.facts.by === "captain"),
    );
    if (waited < this.coalesceMs && !waiting) {
      this.scheduleCoalesceDrain(this.coalesceMs - waited);
      return;
    }
    this.clearCoalesceTimer();
    // Without a source reader the drain goes on in the same tick, as turn order relies on.
    const sourceFacts = this.host.options.selfSourceFactsAsync
      ? await this.host.sourceFacts(rows.some((row) => row.origin === "captain"))
      : undefined;
    if (this.host.disposed() || this.host.running()) return;
    // A quit that lands while the drain waits ends it before it reads the
    // lane again: the rows stay undelivered for the next boot.
    const session = await this.host.seat.ensureSession();
    if (this.host.disposed() || !session || session.isStreaming() || this.host.running()) return;
    // Paused (no account can serve): rows stay queued for a later drain.
    const admitted = await this.host.seat.admitTurn(session);
    if (this.host.disposed() || !admitted || admitted.isStreaming() || this.host.running()) return;
    this.host.seat.serveInstructionsAt(admitted);
    this.host.announceLimitCut();
    // Admission, the instructions served or a cut turn may have queued a
    // wake of their own: the batch is read after it.
    const served = this.host.pictures.serve(
      this.host.options.inbox.pending(FIRSTMATE_RECIPIENT, this.host.now(), {
        limit: LANE_WINDOW_ROWS,
      }),
      admitted,
    );
    const { batch, retry, passed } = laneTurn(
      served.rows,
      {
        waitedOn: (row) => this.host.delivery.waitingOn(row).length > 0,
        awaited: (row) => this.host.delivery.awaitedBy(row).length > 0,
      },
      this.passed,
    );
    if (batch.length === 0) return;
    // A turn carries only its own rows' pictures (`choice-attachments.md`):
    // the lane was read further down than the turn takes.
    const batchImages = this.host.pictures.serve(batch).images;
    // WI-13: a parked captain turn keeps its judgment budget; operational
    // wakes run at the low default. Only the budget reads the batch as one:
    // each action's authority is its own source's (`./turnSources`).
    const thinkingLevel =
      classifyInboxBatch(batch).origin === "captain-turn" || retry
        ? (this.host.options.captainThinking ?? FIRSTMATE_CAPTAIN_THINKING_LEVEL)
        : FIRSTMATE_OPERATIONAL_THINKING_LEVEL;
    admitted.setThinkingLevel(thinkingLevel);
    const aboutCardId = batch
      .map((row) =>
        row.facts?.kind === "answer-missing"
          ? row.facts.aboutCard?.id
          : aboutCardIdFromRef(row.ref),
      )
      .find(Boolean);
    // The line under that card the batch's message was typed as, from its
    // saved message (INF-6115 piece 3).
    const typedUnder = batch
      .map((row) =>
        row.facts?.kind === "answer-missing" || row.facts?.kind === "captain-turn"
          ? row.facts.askId
            ? this.host.options.tasks.capture.getAsk(row.facts.askId)?.typedUnder
            : undefined
          : undefined,
      )
      .find((typed) => typed !== undefined && typed.cardId === aboutCardId);
    const unavailable = this.host.options.knowledge?.availability();
    if (unavailable?.state === "unavailable") {
      if (!this.directionsBlocked) {
        this.host.options.broadcastEvent({
          type: "firstmate_note",
          text: "Your first mate has paused new work because standing directions could not be read. Your saved work is unchanged.",
        });
        this.directionsBlocked = true;
      }
      return;
    }
    this.directionsBlocked = false;
    const captainPlace = [...batch]
      .reverse()
      .map((row) =>
        row.facts?.kind === "captain-turn"
          ? row.facts.place
          : row.facts?.kind === "card-choice" && row.facts.to === "firstmate"
            ? row.facts.place
            : undefined,
      )
      .find((place): place is CaptainInputPlace => place !== undefined);
    const input = servedTurn(
      this.host.context.forTurn(
        undefined,
        undefined,
        typedUnder ?? (aboutCardId ? { cardId: aboutCardId } : undefined),
        undefined,
        sourceFacts,
        captainPlace,
      ),
      batch,
    );
    this.host.options.inbox.markDelivered(batch.map((row) => row.id));
    this.passed = passed;
    this.serveSources(batch);
    this.host.delivery.adopt(batch);
    this.host.takeBacks.serving(batch);
    this.host.turn.aboutCardId = aboutCardId;
    void this.host.runTurn(
      admitted,
      input,
      thinkingLevel,
      batchImages,
      batch.map((row) => ({ id: row.id, attempts: row.attempts })),
    );
  }

  /**
   * The rows a turn serves, each as the source it is once read: a captain
   * turn serves the rows it carries through here too, so a wake riding the
   * captain's words is held as itself, never as the captain's.
   */
  serveSources(rows: readonly InboxRow[]): void {
    this.servedSources = new Map(
      rows.flatMap((row) => {
        const origin = turnOriginOf(
          row,
          (id) => this.host.options.tasks.get(id)?.key || undefined,
          (id) =>
            this.host.options.tasks.get(id)
              ? this.host.options.tasks.capture.automationLead(id)
              : undefined,
        );
        const held = heldReadOf(row, origin);
        return held ? [[row.id, held] as const] : [];
      }),
    );
  }

  /**
   * Arm the coalescing window's re-poke (WI-13). One timer only - the window
   * stays anchored to the first pending wake, so a later wake does not push
   * the drain out. Unref'd so a quiet app can still exit; the clock decides
   * drainability, so this is only the nudge that a lone wake needs when no
   * later wake or tick would otherwise re-drain within the window.
   */
  private scheduleCoalesceDrain(ms: number): void {
    if (this.coalesceTimer) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined;
      void this.host.drain();
    }, ms);
    this.coalesceTimer.unref?.();
  }

  clearCoalesceTimer(): void {
    if (!this.coalesceTimer) return;
    clearTimeout(this.coalesceTimer);
    this.coalesceTimer = undefined;
  }
}
