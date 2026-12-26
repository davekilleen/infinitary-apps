import type { CutOff } from "@shared/authFailure";
import type { SessionBinding } from "../session/session";

/** What a conversation held here knows of this computer's own accounts (`SessionHostOptions.accounts`). */
export type OwnAccounts = {
  /** The account of this computer's own that a resolved binding is, if it is one. */
  of(binding: SessionBinding): string | undefined;
  /** Records a typed cut-off on that account, in this computer's own store. */
  noteCutOff(accountId: string, cutOff: CutOff): void;
  /** Whether that account's Use on here allows `project`, null for work tied to none. */
  allows?(accountId: string, project: string | null): Promise<boolean>;
  holdsModel?(accountId: string, model: string): Promise<boolean>;
};

/** What a turn here says when `heldAccountLeavesOut` stops it (`PlacedEvent` turn_ended `leftOut`). */
// i18n-exempt: an internal signal its home reads by the typed flag beside it; no person reads it.
export const LEFT_OUT_HERE = "This account's Use on here leaves the task's project out.";

/**
 * Whether the account a conversation held here is bound to, one of this
 * computer's own, leaves the task's project out of its Use on
 * (docs/subscriptions-tab.md, "Use on") as this computer's store says now.
 * A home that sends no project (`project` undefined) reads no limit.
 */
export async function heldAccountLeavesOut(
  accounts: OwnAccounts | undefined,
  held: { account: string | undefined; project?: string | null },
): Promise<boolean> {
  if (held.project === undefined || !held.account || !accounts?.allows) return false;
  return !(await accounts.allows(held.account, held.project));
}
