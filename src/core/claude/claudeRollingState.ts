import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { SessionImage, ThinkingLevel } from "../session/session";
import type { ClaudeClientExit } from "./claudeClientProcess";
import type { ClaudeCostSubscription } from "./claudeCostReports";
import type { ClaudeModePolicy, ClaudeModeRole, ClaudeRequestedMode } from "./claudePermissionMode";
import type { MessageQueue } from "./claudeQueryCore";
import type { Pushed } from "./claudeSessionRecord";

export type Connection = {
  /** The session id this client runs, which a renewal can leave behind. */
  sessionId: string;
  fileEventsGeneration: number;
  query: Query;
  input: MessageQueue;
  /** The effort the client is serving at right now. */
  effort: ThinkingLevel | "off";
  /** The client moves a command that holds the turn by itself (`claudeFreesTurn`). */
  freesTurn: boolean;
  /** The session is ending this attachment itself; its stream's end is expected. */
  closing: boolean;
  /** When the session ended its input; a client still running a tick later is stopped. */
  closedAt?: number;
  /** Resolves once the stream is over, the client has exited and the lease is back. */
  done: Promise<void>;
  /** Hands this client's lease on the account's store back, and removes its settings file. */
  release: () => void;
  costReports?: ClaudeCostSubscription;
  /** Watches the clients this attachment spawned, and whether the system refused to start one. */
  exit: ClaudeClientExit;
};

/** One prompt's caller, owned by its starting or running turn. */
export type Completion = { resolve: () => void; reject: (error: Error) => void };
export type Steer = { text: string; images?: SessionImage[]; order?: string };
/** A steer waiting for its owner; one already written to a client names it and its input. */
export type Held = { text: string; sent?: { input: Pushed; connection: Connection } };
/** A steer its owner asked about (`steersInQuestion`), until its client reads it or is gone. */
export type Questioned = {
  input: Pushed;
  connection: Connection;
  since: number;
  answer: (taken: boolean) => void;
};
/**
 * `withheld`: the cut is the client's mode refusing a crewmate's work
 * (`notePermissionMode`), because a Claude Code policy left it there.
 */
export type Interrupt = { at: number; cut?: string; withheld?: "policy" };
/**
 * The mode a client was asked for and why, the one it last reported, once
 * it did, and whether the session moved it to auto mode itself
 * (`bypassTurnedOff`).
 */
export type PermissionRead = {
  requested: ClaudeRequestedMode;
  role: ClaudeModeRole;
  policy: ClaudeModePolicy;
  reported?: string;
  movedToAuto?: true;
};
export type Starting = {
  kind: "starting";
  completion: Completion;
  early: Steer[];
  stopAsked?: Interrupt;
};
export type Running = {
  kind: "running";
  startedAt: number;
  pushed: Pushed[];
  ran: boolean;
  failed: boolean;
  interrupt?: Interrupt;
} & (
  | { by: "prompt"; completion: Completion }
  | {
      by: "continuation";
      joined?: { input?: Pushed; resolve: (result: undefined | "unread") => void };
    }
);
export type Life = "open" | "disposing" | "disposed" | "retired";
