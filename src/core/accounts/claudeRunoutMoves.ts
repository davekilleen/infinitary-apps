import type { Said } from "@shared/i18n/said";

/**
 * Crew work on a Claude account that ran out moves by itself
 * (docs/claude-client.md, "Moving work between Claude accounts"): once a
 * spent allowance cut the account off, each started task still bound to
 * it moves between turns to the account with the most room whose Use on
 * allows its project (docs/subscriptions-tab.md, "Use on"), with its
 * conversation - the move the switch card's click makes. A task of this
 * Mac's moves among this Mac's accounts; a task on a computer that runs
 * work, among that computer's own. Only that cut-off starts a move: an
 * account that serves, whatever its spend priority, keeps its work, and
 * nothing moves back after a reset.
 *
 * A task mid-turn, or mid-move, is tried again at the next sync, so it
 * moves once its turn ends. So is a task with a background job inside its
 * bound: the move ends its client, and with it every command the client
 * runs and the place a waiting one holds in a line, and nobody asked for
 * this move, so it waits for them (`jobInBound`). Past the bound a job
 * holds nothing, so a command that never ends cannot keep a task on a
 * spent account. A task with no allowed account to go to waits, and the
 * switch card (`ClaudeAccountCards`) offers only an account its project
 * allows.
 */
export type ClaudeRunoutMovesOptions = {
  /** The Claude accounts of one place: this Mac's, or each computer's that runs work by its key. */
  accounts: () => { id: string; label: string; enabled: boolean }[];
  /**
   * Whether a spent allowance cut the account off (`no_headroom`): this
   * Mac's `AccountVault.cutOff`, or the cut-off a computer that runs work
   * last said stands on its own account.
   */
  spent: (accountId: string) => boolean;
  /** The started tasks still bound to the account. */
  tasksOn: (accountId: string) => { id: string }[];
  /** The allowed account the task would move to (`claudeRunOutTarget`). */
  target: (taskId: string, fromAccountId: string) => string | undefined;
  /**
   * Whether a background job of the task runs inside its bound
   * (`IdleLadder.jobInBound`): its client's background work, a job in the
   * app's runner, or a run in its computer's heavy-run line.
   */
  jobInBound: (taskId: string) => boolean;
  /**
   * The move itself (`TaskMoves.switchAccount`): it refuses a task mid-turn
   * or already moving, and writes the task's timeline and feed line.
   */
  move: (
    taskId: string,
    toAccountId: string,
    ranOut: { fromLabel: string },
  ) => Promise<{ ok: boolean; said: Said }>;
  /** A move that threw, said on the task like any failed move. */
  failed: (taskId: string, fromLabel: string, error: unknown) => void;
};

export class ClaudeRunoutMoves {
  /** Tasks whose move is under way, so a sync while it runs does not ask again. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: ClaudeRunoutMovesOptions) {}

  /** Whether a task on the spent account has an allowed account to move to by itself. */
  movesByItself(taskId: string, fromAccountId: string): boolean {
    return this.options.target(taskId, fromAccountId) !== undefined;
  }

  /** Start the move of every task on a spent account that has somewhere to go. */
  sync(): void {
    for (const account of this.options.accounts()) {
      if (!account.enabled || !this.options.spent(account.id)) continue;
      for (const task of this.options.tasksOn(account.id)) {
        if (this.inFlight.has(task.id)) continue;
        if (this.options.jobInBound(task.id)) continue;
        const to = this.options.target(task.id, account.id);
        if (!to) continue;
        this.inFlight.add(task.id);
        void this.options
          .move(task.id, to, { fromLabel: account.label })
          .catch((error) => this.options.failed(task.id, account.label, error))
          .finally(() => this.inFlight.delete(task.id));
      }
    }
  }
}
