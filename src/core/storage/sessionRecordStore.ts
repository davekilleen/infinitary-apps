import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { appendFile, mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type SessionCopier,
  type SessionMirrorOutcome,
  sessionCopyThread,
} from "./sessionCopyThread";
import { sidecarPathOf } from "./sessionReader";

export type { SessionMirrorOutcome } from "./sessionCopyThread";

/**
 * A Claude-served rolling session's durable record (W1 S6): the app's own
 * copy of the client's transcript, one JSONL file per session in the spec's
 * record dir - the seat's `userData/firstmate/claude/`, a crewmate's
 * `crewmates/<task>/sessions/` - and beside each one a sidecar
 * `<sessionId>.served.jsonl` carrying what the transcript cannot: the
 * contract that served the session, when its spec stamps one, and where
 * each prompt landed.
 *
 * Why a copy at all: Claude's client keeps its own transcript under its
 * config dir and sweeps it after `cleanupPeriodDays` (30 by default), and
 * every session runs with `settingSources: []`, so no person's longer
 * setting is ever read. "Sessions are durable and nothing prunes them"
 * (AGENTS.md) therefore needs a copy the app owns. The session copies the
 * client's file here at every boundary (`mirror`): the copy is the client's
 * file, byte for byte, so it grows only by what the client appended since.
 * The passes run on a thread of their own (`sessionCopyThread`), one at a
 * time per copy, so the main thread never waits on the disk for them.
 * (The SDK's own session store is not used: resuming from it makes the SDK
 * read the person's Claude credential and copy it into a temporary config
 * dir, and the app never reads a provider token - docs/claude-client.md.)
 *
 * One writer: this class is the only code that writes these files, and
 * nothing here deletes.
 */

export type SessionRecordEntry = { type: string; uuid?: string; [key: string]: unknown };

/**
 * One served message, by the id the client acknowledged it under: its
 * transcript records a prompt as its own entry under that uuid, and a steer
 * folded into a running turn as an attachment naming it as `source_uuid`.
 */
export type SessionServedMessage = { textSha256: string; uuid: string };

export type SessionSidecarRecord =
  | {
      kind: "contract";
      at: number;
      version: string;
      prompt_sha: string;
      instructions_sha?: string;
      tools_sha: string;
      /** Each tool's own sha, when the role's stamp names them (`ContractStamp.tools`). */
      tool_shas?: Record<string, string>;
      /** The app builds that wrote it, when the role's stamp names them (`ContractStamp.build`). */
      build?: string;
    }
  | {
      kind: "served";
      /** Digests of the explicit personal instruction file and SKILL.md index. */
      personalResources?: { instructions: string | null; skills: string };
      at: number;
      /** The prompt, when the client took it in. */
      prompt: SessionServedMessage | null;
      steers: SessionServedMessage[];
    }
  | {
      /**
       * The session goes on from a cut copy of `from` (`claudeCutCopy.ts`):
       * its first `lines` lines are that session's, so a reader of both
       * records passes them over.
       */
      kind: "cut";
      at: number;
      from: string;
      lines: number;
    };

/** A session id is a file name here, so only the client's own id shape is accepted. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * A copy's passes: the one asked and not yet started, which every later ask
 * joins, and the end of the last one asked.
 */
type CopyQueue = {
  waiting: { source: string; outcome: Promise<SessionMirrorOutcome> } | undefined;
  done: Promise<void>;
};

/**
 * A copy's entries, parsed once and extended as the copy grows: a rolling
 * session is never re-read or re-parsed whole at a turn's end.
 */
type ParsedCopy = {
  entries: SessionRecordEntry[];
  byUuid: Map<string, SessionRecordEntry>;
  /** Bytes of the copy read so far. */
  offset: number;
  /** The bytes after the last newline read: a line the client was still writing. */
  partial: Buffer;
  /** The file read, by its inode: a copy written again whole (`SavedOutsideData`) is read from its start. */
  ino: number;
};

export type SessionRecordIndex = {
  entries: readonly SessionRecordEntry[];
  byUuid: ReadonlyMap<string, SessionRecordEntry>;
};

export class SessionRecordStore {
  /** Each sidecar's pending append, so stamps land in call order. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly parsed = new Map<string, ParsedCopy>();
  /** Each copy's read in progress (`catchUp`), so two never parse the same lines. */
  private readonly reading = new Map<string, Promise<void>>();
  /** Each copy's passes asked and not yet done. */
  private readonly copies = new Map<string, CopyQueue>();

  constructor(
    private readonly dir: string,
    private readonly copier: SessionCopier = sessionCopyThread(),
  ) {}

  transcriptPath(sessionId: string): string {
    return join(this.dir, `${checked(sessionId)}.jsonl`);
  }

  sidecarPath(sessionId: string): string {
    return sidecarPathOf(this.transcriptPath(sessionId));
  }

  has(sessionId: string): boolean {
    const path = this.transcriptPath(sessionId);
    return existsSync(path) && statSync(path).size > 0;
  }

  /**
   * Bring the copy up to the client's file: append whatever the client
   * wrote since the last pass. The copy must be a prefix of the client's
   * file - the client only ever appends - so a file that no longer extends
   * it (rewritten, or a different session under the same id) is never
   * spliced in; the pass reports it and leaves the copy alone.
   *
   * It answers with a pass that started after the ask: an ask while one
   * waits to start joins it, and an ask while one runs waits for the next,
   * so a burst of asks costs at most two passes.
   */
  mirror(sessionId: string, source: string | null): Promise<SessionMirrorOutcome> {
    if (!source) return Promise.resolve({ kind: "no-source" });
    const target = this.transcriptPath(sessionId);
    const queue = this.copies.get(target) ?? { waiting: undefined, done: Promise.resolve() };
    if (queue.waiting) {
      // The newest source wins: a session moved to another login folder reads from there.
      queue.waiting.source = source;
      return queue.waiting.outcome;
    }
    const outcome: Promise<SessionMirrorOutcome> = queue.done.then(() => {
      queue.waiting = undefined;
      return this.copier.pass(waiting.source, target);
    });
    const waiting: NonNullable<CopyQueue["waiting"]> = { source, outcome };
    queue.waiting = waiting;
    const done = outcome.then(
      () => {},
      () => {},
    );
    queue.done = done;
    this.copies.set(target, queue);
    void done.then(() => {
      if (this.copies.get(target)?.done === done) this.copies.delete(target);
    });
    return outcome;
  }

  /**
   * The same pass with the main thread waiting for it: for the seat's turn
   * close, which reads where its prompt landed at once (`servedState`). It
   * runs behind the one pass the copy thread has in hand, if any, ahead of
   * every pass still waiting to be handed to it, and the copy is whole when
   * it returns. Throws when the pass outlasts `COPY_WAIT_MS`, and the copy
   * is then read as it stands.
   */
  mirrorNow(sessionId: string, source: string | null): SessionMirrorOutcome {
    if (!source) return { kind: "no-source" };
    return this.copier.passWaiting(source, this.transcriptPath(sessionId));
  }

  /**
   * The record of a session whose transcript the app wrote itself, before
   * its client's copy: the pass over words from outside finds that copy by
   * this one, so this one is there first.
   */
  async begin(
    sessionId: string,
    transcript: string,
    sidecar: readonly SessionSidecarRecord[],
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(
      this.sidecarPath(sessionId),
      sidecar.map((record) => `${JSON.stringify(record)}\n`).join(""),
      { flag: "wx" },
    );
    await writeFile(this.transcriptPath(sessionId), transcript, { flag: "wx" });
  }

  /** Takes back what `begin` wrote. */
  async discard(sessionId: string): Promise<void> {
    await rm(this.transcriptPath(sessionId), { force: true });
    await rm(this.sidecarPath(sessionId), { force: true });
  }

  entries(sessionId: string): readonly SessionRecordEntry[] {
    return this.index(sessionId).entries;
  }

  /**
   * The copy's entries and their index by uuid, reading only what the copy
   * gained since the last call. A complete line is parsed once; a line the
   * client was still writing waits for its end.
   */
  index(sessionId: string): SessionRecordIndex {
    const path = this.transcriptPath(sessionId);
    const { copy, size } = this.parsedCopy(path);
    if (size > copy.offset) {
      const fd = openSync(path, "r");
      let fresh: Buffer;
      try {
        fresh = readAt(fd, copy.offset, size - copy.offset);
      } finally {
        closeSync(fd);
      }
      copy.offset = size;
      const bytes = Buffer.concat([copy.partial, fresh]);
      const end = bytes.lastIndexOf(0x0a);
      // A copy of the unfinished line, never a view: a view keeps the whole
      // read alive for as long as the copy is held (INF-2392).
      copy.partial = end < 0 ? bytes : Buffer.from(bytes.subarray(end + 1));
      if (end >= 0) {
        for (const entry of parseLines(bytes.subarray(0, end).toString("utf8"))) {
          copy.entries.push(entry);
          if (typeof entry.uuid === "string") copy.byUuid.set(entry.uuid, entry);
        }
      }
    }
    return copy;
  }

  /**
   * Let go of the session's parsed entries: its session ended, or a renewal
   * moved it to a new id. The copy on disk stays; a later `index` reads it
   * again from its start. Without this, every session the app ever read
   * stayed parsed in memory for as long as the app ran (INF-2392).
   */
  release(sessionId: string): void {
    this.parsed.delete(this.transcriptPath(sessionId));
  }

  holdsParsed(sessionId: string): boolean {
    return this.parsed.has(this.transcriptPath(sessionId));
  }

  /**
   * Read what the copy gained since the last read without holding the main
   * thread (INF-2408): the bytes are read off it, and their lines are parsed
   * one per turn of the event loop. Each line parsed moves the copy on by
   * itself, so an `index` in between carries on from where the read stands.
   * One read runs per copy at a time; a second waits for it and reads what
   * came after. It settles once the copy holds every complete line the file
   * had; a line the client was still writing waits for its end, as in `index`.
   * A copy let go of while it reads (`release`) stays let go of.
   */
  async catchUp(sessionId: string): Promise<void> {
    const path = this.transcriptPath(sessionId);
    let held = this.parsed.get(path);
    for (;;) {
      const running = this.reading.get(path);
      if (running) {
        await running;
        continue;
      }
      if (held && !this.parsed.has(path)) return;
      const { copy, size } = this.parsedCopy(path);
      held = copy;
      const offset = copy.offset;
      if (size <= offset) return;
      const read = this.readLines(path, copy, size).finally(() => {
        if (this.reading.get(path) === read) this.reading.delete(path);
      });
      this.reading.set(path, read);
      await read;
      // A file that gave no more than it had read before has nothing left to read.
      if (this.parsed.get(path) === copy && copy.offset === offset) return;
    }
  }

  private async readLines(path: string, copy: ParsedCopy, size: number): Promise<void> {
    const start = copy.offset;
    const carried = copy.partial;
    const fresh = await readRange(path, start, size - start);
    const bytes = Buffer.concat([carried, fresh]);
    // The read stops wherever anything else read further or started the copy over.
    const ours = (at: number) => this.parsed.get(path) === copy && copy.offset === at;
    let from = 0;
    let at = start;
    for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, from)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!ours(at)) return;
      for (const entry of parseLines(bytes.subarray(from, end).toString("utf8"))) {
        copy.entries.push(entry);
        if (typeof entry.uuid === "string") copy.byUuid.set(entry.uuid, entry);
      }
      at = start + end + 1 - carried.length;
      copy.offset = at;
      copy.partial = Buffer.alloc(0);
      from = end + 1;
    }
    if (!ours(at)) return;
    copy.offset = start + fresh.length;
    // A copy of the unfinished line, never a view of the whole read (INF-2392).
    copy.partial = Buffer.from(bytes.subarray(from));
  }

  /** A copy's parsed state, started over when the file was written again whole. */
  private parsedCopy(path: string): { copy: ParsedCopy; size: number } {
    const facts = existsSync(path) ? statSync(path) : undefined;
    const size = facts?.size ?? 0;
    const ino = facts?.ino ?? 0;
    let copy = this.parsed.get(path);
    if (!copy || (copy.offset > 0 && copy.ino !== ino)) {
      copy = { entries: [], byUuid: new Map(), offset: 0, partial: Buffer.alloc(0), ino };
      this.parsed.set(path, copy);
    }
    copy.ino = ino;
    return { copy, size };
  }

  stamp(sessionId: string, record: SessionSidecarRecord): Promise<void> {
    const path = this.sidecarPath(sessionId);
    const previous = this.tails.get(path) ?? Promise.resolve();
    const next = previous.then(async () => {
      mkdirSync(this.dir, { recursive: true });
      await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
    });
    // A failed write fails its own caller; the next one still runs.
    this.tails.set(
      path,
      next.catch(() => {}),
    );
    return next;
  }

  sidecar(sessionId: string): SessionSidecarRecord[] {
    const path = this.sidecarPath(sessionId);
    return existsSync(path) ? (readEntries(path) as unknown as SessionSidecarRecord[]) : [];
  }

  /** Resolves once every stamp and copy pass asked so far is done. */
  async flushed(): Promise<void> {
    await Promise.all([
      ...this.tails.values(),
      ...[...this.copies.values()].map((copy) => copy.done),
    ]);
  }
}

function checked(sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
  return sessionId;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

/** `length` bytes of a file from `position`, read off the main thread. */
async function readRange(path: string, position: number, length: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Every complete JSON line of a file; a torn line (a crash mid-append) is skipped. */
function readEntries(path: string): SessionRecordEntry[] {
  return parseLines(readFileSync(path, "utf8"));
}

function parseLines(text: string): SessionRecordEntry[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const parsed = JSON.parse(line) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? [parsed as SessionRecordEntry]
        : [];
    } catch {
      return [];
    }
  });
}
