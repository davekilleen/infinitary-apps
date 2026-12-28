import type { SaidPart } from "@shared/i18n/said";
import type { AccountServeability } from "./idleAccountHolds";
import { spentHoldPart } from "./switchLines";

/** Of `accounts`, the one whose hold on `model` ends first: when a wait for any of them can end. */
export function firstToReset(
  serving: AccountServeability | undefined,
  accounts: readonly string[],
  model: string,
): string | undefined {
  const resets = accounts.flatMap((account) => {
    const hold = serving?.modelHeld?.(account, model);
    return hold ? [{ account, at: hold.resetsAt }] : [];
  });
  return resets.sort((a, b) => a.at - b.at)[0]?.account;
}

/** A standing model hold as heard by the task that cannot open or move onto it. */
export function heldModelPart(
  serving: AccountServeability | undefined,
  account: string,
  model: string,
  now: number,
): SaidPart | undefined {
  const hold = serving?.modelHeld?.(account, model);
  return hold && serving
    ? spentHoldPart({ ...hold, provider: serving.providerName(account), model }, now)
    : undefined;
}
