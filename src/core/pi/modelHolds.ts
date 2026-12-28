/**
 * Spent allowances held on one model of an account (`AccountRecord.modelHolds`),
 * by model id: a credits-only model the provider refused while the plan's
 * own allowance had room, or a model whose group's own limit is spent
 * (`limit`, the group's name, as an Antigravity usage report names it). The
 * account serves its other models.
 *
 * A hold ends at `resetsAt`, when the store names another login, on the
 * captain's Try again (`AccountVault.tryPastSpent`), when a reading shows
 * more usage credits left than `creditsLeft`, the least the sensor read
 * since it was held (`creditsRose`), when a usage report names every limit
 * in `spent`, whose spending the hold is for, with room again (`showsRoom`,
 * while a hold saved before `spent` was kept waits for its reset until a
 * repeat refusal records them), when a reading shows more of the model's own
 * allowance left than `modelLeft`, kept the same way (`modelRoomRose`), or
 * when a turn begun after the last refusal is served on the model
 * (`noteServed`). A reading, like a turn, counts only when it began after
 * the last refusal (`beganSince`). The functions edit the row in place and answer whether it
 * changed, so the vault saves and announces it.
 */
export type ModelHold = {
  since: number;
  /** The provider's latest refusal, when it refused again after `since`. */
  refusedAt?: number;
  resetsAt: number;
  creditsLeft?: number;
  /** Percent; absent on a hold from an older build, or with no such window read yet. */
  modelLeft?: number;
  /**
   * Count of early releases on a model-room rise that were refused again before
   * the old `resetsAt`. Each false release raises the rise needed next time so
   * small creeping readings do not flap while a real early reset still ends it.
   */
  falseReleases?: number;
  limit?: string;
  spent?: string[];
};

/**
 * The provider's usage numbers can trail its refusal, so a reading this soon
 * after one is not yet proof of room on a hold with nothing to compare it to.
 */
const READING_SETTLES_MS = 10 * 60_000;
const FALSE_RELEASE_RISE_STEP = 10;
const FALSE_RELEASE_RISE_CAP = 25;

type EarlyRelease = { refusedAt: number; resetsAt: number; falseReleases: number };

type Row = { modelHolds?: Record<string, ModelHold> };

/** What a refusal holds a model with. */
type NewHold = Pick<ModelHold, "resetsAt" | "creditsLeft" | "modelLeft" | "limit" | "spent">;

/**
 * Combine the spent limit names a standing hold already knows with those a
 * repeat refusal at the same reset names, keeping order and dropping
 * duplicates. Answers undefined when nothing changed.
 */
export function mergeSpent(
  standing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] | undefined {
  if (!incoming || incoming.length === 0) return undefined;
  const merged = [...(standing ?? [])];
  let added = false;
  for (const name of incoming) {
    if (!merged.includes(name)) {
      merged.push(name);
      added = true;
    }
  }
  return added ? merged : undefined;
}

/**
 * Hold `model` until `resetsAt`. The same model refused again keeps the
 * hold it has, learning a new reset, what is spent until it, when it was
 * refused and a lower reading of its own allowance. Answers whether a new
 * hold began, and whether the row changed at all.
 */
function holdModel(
  row: Row,
  model: string,
  hold: NewHold,
  now: number,
  resumed?: EarlyRelease,
): { began: boolean; changed: boolean } {
  const standing = row.modelHolds?.[model];
  if (standing && standing.resetsAt > now) {
    const lefts = [standing.modelLeft, hold.modelLeft].filter((left) => left !== undefined);
    const modelLeft = lefts.length > 0 ? Math.min(...lefts) : undefined;
    const sameReset = standing.resetsAt === hold.resetsAt;
    const spent = sameReset
      ? mergeSpent(standing.spent, hold.spent)
      : hold.spent?.length
        ? [...hold.spent]
        : undefined;
    // Named groups recover from their spent limits, not a newer refusal timestamp.
    if (
      sameReset &&
      hold.limit !== undefined &&
      standing.limit === hold.limit &&
      spent === undefined &&
      modelLeft === standing.modelLeft
    ) {
      return { began: false, changed: false };
    }
    row.modelHolds = {
      ...row.modelHolds,
      [model]: {
        ...standing,
        refusedAt: now,
        resetsAt: hold.resetsAt,
        ...(modelLeft !== undefined ? { modelLeft } : {}),
        ...(spent !== undefined ? { spent } : {}),
      },
    };
    return { began: false, changed: true };
  }
  row.modelHolds = {
    ...row.modelHolds,
    [model]: {
      since: now,
      ...(resumed ? { falseReleases: resumed.falseReleases + 1 } : {}),
      resetsAt: hold.resetsAt,
      ...(hold.creditsLeft !== undefined ? { creditsLeft: hold.creditsLeft } : {}),
      ...(hold.modelLeft !== undefined ? { modelLeft: hold.modelLeft } : {}),
      ...(hold.limit !== undefined ? { limit: hold.limit } : {}),
      ...(hold.spent?.length ? { spent: [...hold.spent] } : {}),
    },
  };
  return { began: true, changed: true };
}

/** The hold standing on `model`, or undefined once its reset has passed. */
function standingHold(row: Row, model: string, now: number): ModelHold | undefined {
  const standing = row.modelHolds?.[model];
  return standing && standing.resetsAt > now ? { ...standing } : undefined;
}

/** The held models whose reset has passed. */
function lapsedHolds(row: Row, now: number): string[] {
  return Object.entries(row.modelHolds ?? {})
    .filter(([, hold]) => hold.resetsAt <= now)
    .map(([model]) => model);
}

/**
 * Whether a turn or a reading begun at `startedAt` can prove room on a held
 * model: only one begun after the last refusal, since a request already in
 * flight then can still answer with what stood before it.
 */
function beganSince(hold: ModelHold, startedAt: number): boolean {
  return startedAt > (hold.refusedAt ?? hold.since);
}

/**
 * A reading showed this much of the account's usage credits left (0 while
 * they are spent or switched off). A hold observed against fewer ends:
 * credits were added. A lower reading is the sensor catching up with the
 * refusal, so the hold keeps it. A reading begun before the refusal
 * (`beganSince`) can only lower what the hold already keeps. Answers the
 * models whose hold ends, and whether the row changed.
 */
function creditsRose(
  row: Row,
  creditsLeft: number,
  startedAt: number,
): { ended: string[]; changed: boolean } {
  const holds = row.modelHolds;
  if (!holds) return { ended: [], changed: false };
  const ended: string[] = [];
  let changed = false;
  const next: Record<string, ModelHold> = {};
  for (const [model, hold] of Object.entries(holds)) {
    const since = beganSince(hold, startedAt);
    if (since && hold.creditsLeft !== undefined && creditsLeft > hold.creditsLeft) {
      ended.push(model);
      continue;
    }
    if (!since && hold.creditsLeft === undefined) {
      next[model] = hold;
      continue;
    }
    if (hold.creditsLeft === undefined || creditsLeft < hold.creditsLeft) changed = true;
    next[model] = { ...hold, creditsLeft: Math.min(creditsLeft, hold.creditsLeft ?? creditsLeft) };
  }
  if (ended.length > 0) changed = true;
  if (!changed) return { ended, changed };
  if (Object.keys(next).length > 0) row.modelHolds = next;
  else delete row.modelHolds;
  return { ended, changed };
}

/**
 * A reading showed `leftOf(model)` percent of each model's own allowance
 * left, undefined where it has no window of its own. A hold observed against
 * less ends: the provider gave the model room back before the reset it named.
 * A lower reading is the sensor catching up with the refusal, so the hold
 * keeps it. A hold with nothing to compare to ends on any room once the
 * provider's numbers have settled (`READING_SETTLES_MS`), and until then
 * keeps what it reads. A reading begun before the refusal (`beganSince`) can
 * only lower what the hold already keeps. Answers the models whose hold
 * ends, and whether the row changed.
 */
function modelRoomRose(
  row: Row,
  leftOf: (model: string) => number | undefined,
  startedAt: number,
): { ended: string[]; changed: boolean } {
  const ended: string[] = [];
  let changed = false;
  for (const [model, hold] of Object.entries(row.modelHolds ?? {})) {
    const left = leftOf(model);
    if (left === undefined) continue;
    const since = beganSince(hold, startedAt);
    if (!since && hold.modelLeft === undefined) continue;
    const settled = startedAt - (hold.refusedAt ?? hold.since) >= READING_SETTLES_MS;
    const against = hold.modelLeft ?? (settled ? 0 : left);
    const minRise = hold.falseReleases
      ? Math.min(FALSE_RELEASE_RISE_CAP, hold.falseReleases * FALSE_RELEASE_RISE_STEP)
      : 0;
    if (since && left > against && (minRise === 0 || left >= Math.min(100, against + minRise))) {
      ended.push(model);
    } else if (hold.modelLeft === undefined || left < hold.modelLeft) {
      row.modelHolds = { ...row.modelHolds, [model]: { ...hold, modelLeft: left } };
      changed = true;
    }
  }
  return { ended, changed };
}

/** End the named holds, or every one. Answers whether any ended. */
function endHolds(row: Row, models?: readonly string[]): boolean {
  if (!row.modelHolds) return false;
  const kept = Object.entries(row.modelHolds).filter(
    ([model]) => models !== undefined && !models.includes(model),
  );
  if (kept.length === Object.keys(row.modelHolds).length) return false;
  if (kept.length > 0) row.modelHolds = Object.fromEntries(kept);
  else delete row.modelHolds;
  return true;
}

/** Where the book reads and saves the account rows (the vault, their one writer). */
export type ModelHoldRows = {
  row(accountId: string): Row | undefined;
  save(): void;
  /** A hold began or ended: serveability listeners hear it (`AccountVault.onCutOffChange`). */
  changed(accountId: string): void;
  now(): number;
};

/** The vault's model holds, over its rows. */
export class ModelHoldBook {
  private readonly earlyReleases = new Map<string, EarlyRelease>();

  constructor(private readonly rows: ModelHoldRows) {}

  private releaseKey(accountId: string, model: string): string {
    return `${accountId}\0${model}`;
  }

  private clearEarlyReleases(accountId: string, models?: readonly string[]): void {
    if (models) {
      for (const model of models) this.earlyReleases.delete(this.releaseKey(accountId, model));
      return;
    }
    const prefix = `${accountId}\0`;
    for (const key of this.earlyReleases.keys()) {
      if (key.startsWith(prefix)) this.earlyReleases.delete(key);
    }
  }

  /** Hold `model` on the account until `resetsAt` (`holdModel`). */
  hold(accountId: string, model: string, hold: NewHold): void {
    const row = this.rows.row(accountId);
    if (!row) return;
    const now = this.rows.now();
    const key = this.releaseKey(accountId, model);
    const prior = this.earlyReleases.get(key);
    this.earlyReleases.delete(key);
    const resumed = prior && prior.resetsAt > now ? prior : undefined;
    const held = holdModel(row, model, hold, now, resumed);
    if (held.changed) this.rows.save();
    if (held.began) this.rows.changed(accountId);
  }

  /** The hold standing on one model of the account, until its reset. */
  held(accountId: string, model: string): ModelHold | undefined {
    const row = this.rows.row(accountId);
    if (!row) return undefined;
    const lapsed = lapsedHolds(row, this.rows.now());
    if (lapsed.length > 0) this.end(accountId, lapsed);
    return standingHold(row, model, this.rows.now());
  }

  /** Every hold standing on the account, until its reset, as its row reports them. */
  standing(
    accountId: string,
  ): { model: string; since: number; resetsAt: number; limit?: string }[] {
    const row = this.rows.row(accountId);
    const now = this.rows.now();
    return Object.entries(row?.modelHolds ?? {})
      .filter(([, hold]) => hold.resetsAt > now)
      .map(([model, hold]) => ({
        model,
        since: hold.since,
        resetsAt: hold.resetsAt,
        ...(hold.limit !== undefined ? { limit: hold.limit } : {}),
      }));
  }

  /**
   * A reading begun at `startedAt` showed this much usage credits left
   * (`creditsRose`); answers whether a hold ended.
   */
  noteCreditsLeft(accountId: string, creditsLeft: number, startedAt: number): boolean {
    const row = this.rows.row(accountId);
    if (!row) return false;
    const rose = creditsRose(row, creditsLeft, startedAt);
    if (rose.ended.length > 0) this.clearEarlyReleases(accountId, rose.ended);
    if (rose.changed) this.rows.save();
    if (rose.ended.length > 0) this.rows.changed(accountId);
    return rose.ended.length > 0;
  }

  /**
   * A reading begun at `startedAt` showed this much of each model's own
   * allowance left (`modelRoomRose`).
   */
  noteModelRoom(
    accountId: string,
    leftOf: (model: string) => number | undefined,
    startedAt: number,
  ): void {
    const row = this.rows.row(accountId);
    if (!row) return;
    const rose = modelRoomRose(row, leftOf, startedAt);
    if (rose.ended.length === 0) {
      if (rose.changed) this.rows.save();
      return;
    }
    const released = rose.ended
      .map((model) => [model, row.modelHolds?.[model]] as const)
      .filter((pair): pair is readonly [string, ModelHold] => pair[1] !== undefined);
    this.end(accountId, rose.ended);
    for (const [model, h] of released) {
      this.earlyReleases.set(this.releaseKey(accountId, model), {
        refusedAt: h.refusedAt ?? h.since,
        resetsAt: h.resetsAt,
        falseReleases: h.falseReleases ?? 0,
      });
    }
  }

  /** A turn begun at `startedAt` was served on `model` (`beganSince`). */
  noteServed(accountId: string, model: string, startedAt: number): void {
    const key = this.releaseKey(accountId, model);
    const prior = this.earlyReleases.get(key);
    if (prior && startedAt > prior.refusedAt) this.earlyReleases.delete(key);
    const row = this.rows.row(accountId);
    const hold = row?.modelHolds?.[model];
    if (hold && beganSince(hold, startedAt)) this.end(accountId, [model]);
  }

  /** End the named holds on the account, or every one. */
  end(accountId: string, models?: readonly string[]): void {
    this.clearEarlyReleases(accountId, models);
    const row = this.rows.row(accountId);
    if (!row || !endHolds(row, models)) return;
    this.rows.save();
    this.rows.changed(accountId);
  }
}
