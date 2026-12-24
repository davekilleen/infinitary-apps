import type { FmEvent } from "@shared/events";
import type { LastRound, LastTurn, TakeUp } from "@shared/lastTurn";

type Behind = Extract<TakeUp, { state: "waiting" }>["behind"];

/** What the running turn is on, as the agent knows it when a message has to wait. */
export type TakeUpHost = {
  now(): number;
  behind(): Behind;
  broadcastEvent(event: FmEvent): void;
};

/**
 * Which of the captain's messages wait behind a running turn, and when the
 * first mate took each up (docs/composer.md "The last turn"). A message
 * counts as taken up when the backend witnesses its read (`input_read`),
 * never when the session accepts the steer, which it may hold for minutes.
 * Kept in memory only: a restart ends the turn that was waited on.
 */
export class TakeUps {
  private readonly held = new Map<string, TakeUp>();
  private turnBeganAt = 0;

  constructor(private readonly host: TakeUpHost) {}

  /** The message was sent while a turn runs, so that turn's work comes first. */
  waits(askId: string): void {
    this.tell(askId, {
      state: "waiting",
      behind: this.host.behind(),
      since: this.turnBeganAt,
    });
  }

  /** A turn began: a message still waiting that it does not carry now waits behind this one. */
  turnBegan(carried: readonly string[]): void {
    this.turnBeganAt = this.host.now();
    for (const [askId, takeUp] of [...this.held])
      if (takeUp.state === "waiting" && !carried.includes(askId)) this.waits(askId);
  }

  /** The turn read these messages; one that never waited says nothing. */
  read(askIds: readonly string[]): void {
    for (const askId of askIds)
      if (this.held.get(askId)?.state === "waiting")
        this.tell(askId, { state: "taken", at: this.host.now() });
  }

  /** The turn that read these ended, or they were taken back: nothing is left to say of them. */
  forget(askIds: Iterable<string>): void {
    for (const askId of askIds) this.held.delete(askId);
  }

  clear(): void {
    this.held.clear();
  }

  /** The last turn as saved, with what is known now, for a window that opens during the wait. */
  onto(turn: LastTurn | null): LastTurn | null {
    if (!turn) return null;
    const known = <T extends LastRound>(round: T): T => {
      const takeUp = round.askId === undefined ? undefined : this.held.get(round.askId);
      return takeUp ? { ...round, takeUp } : round;
    };
    return { ...known(turn), ...(turn.previous ? { previous: known(turn.previous) } : {}) };
  }

  private tell(askId: string, takeUp: TakeUp): void {
    this.held.set(askId, takeUp);
    this.host.broadcastEvent({ type: "firstmate_take_up", askId, takeUp });
  }
}
