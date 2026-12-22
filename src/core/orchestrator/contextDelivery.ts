import { createHash } from "node:crypto";

/**
 * What one model context has read of the first mate's saved facts
 * (INF-1712, docs/orchestrator-contract.md "What a context carries"): a
 * context's first input carries every section whole, and each later input
 * carries only the sections and rows that changed since the model read
 * them, with the ones gone named as removed. A section that says which
 * fields name its rows goes further: a changed row the model holds carries
 * those fields and the facts that changed, never the whole row.
 *
 * The model's view advances only on the backend's read witness
 * (`input_read`), never when an input is built or queued, so an unread
 * steer or a failed turn sends its changes again. Each read applies its
 * own changes in read order, which is how the model read them; a fold,
 * a new session or anything else that leaves the view uncertain resets it,
 * and the next input is complete again.
 */

/** One section of a context: rows by a stable id, or one value. */
export type ContextSection =
  | {
      kind: "rows";
      rows: ReadonlyArray<{ id: string; value: unknown; same?: unknown }>;
    }
  /** Rows sent by fact once read; `names` are the fields every update repeats to say whose it is. */
  | {
      kind: "facts";
      names: readonly string[];
      rows: ReadonlyArray<{ id: string; value: Readonly<Record<string, unknown>> }>;
    }
  /** `value` undefined: the section is empty now. */
  | { kind: "whole"; value: unknown; same?: unknown };

/**
 * `same` is what decides "unchanged" when the value carries words that
 * move with the clock; it defaults to the value itself.
 */
type View = Map<string, string | Map<string, Row>>;

/** A row as the model holds it: one value, or each fact of a row sent by fact. */
type Row = string | Facts;
type Facts = ReadonlyMap<string, string>;

/** Facts merged into the held row in read order, as the model merges them. */
type Update = { set: Facts; gone: string[] };

type Change =
  | { kind: "rows"; set: Map<string, Row>; updated?: Map<string, Update>; removed: string[] }
  | { kind: "whole"; set?: string; removed?: true };

type Offer = { complete: boolean; view: View; changes: Map<string, Change>; onRead?: () => void };

/** The newest offers kept for a read witness; older inputs were never read. */
const OFFERS_KEPT = 32;

// A complete context says once how a later one reads, so the per-turn "changes" line stays a
// word (INF-10098); every context after a fold or a restart is complete again.
export const DELIVERY_COMPLETE =
  "complete: every saved section as it stands now; a section not listed is empty. A later context with delivery changes carries only what changed since the last context you read: a section, row or fact of a row not listed there is unchanged; changed rows replace the earlier row with the same id; updated rows carry only the facts that changed in a row you already hold: each replaces that fact, gone names facts the row no longer has, its other facts stand, and one for a row you do not hold is ignored; removed names ids no longer current; removed_sections names sections now empty.";
export const DELIVERY_CHANGES = "changes";

export class ContextDelivery {
  /** The model's view, undefined when the next input must be complete. */
  private view: View | undefined;
  private offers = new Map<string, Offer>();
  private expected = new Map<string, Offer[]>();

  get completeNext(): boolean {
    return this.view === undefined;
  }

  /**
   * Forget the model's view: the next context is complete. Inputs already
   * sent keep their expected reads, since one still queued may be read after
   * that complete one and replace what it said.
   */
  reset(): void {
    this.view = undefined;
  }

  /**
   * The sections to serve: every one when the view is unknown, else the
   * changes. Pure until `offer` names the body it went out in.
   */
  render(sections: Record<string, ContextSection>): {
    payload: Record<string, unknown>;
    complete: boolean;
    offer: Omit<Offer, "onRead">;
  } {
    const complete = this.view === undefined;
    const before = this.view ?? new Map();
    const payload: Record<string, unknown> = {};
    const removedSections: string[] = [];
    const view: View = new Map();
    const changes = new Map<string, Change>();
    for (const [name, section] of Object.entries(sections)) {
      if (section.kind === "whole") {
        const was = before.get(name);
        if (section.value === undefined) {
          if (!complete && typeof was === "string") {
            removedSections.push(name);
            changes.set(name, { kind: "whole", removed: true });
          }
          continue;
        }
        const key = stable(section.same ?? section.value);
        view.set(name, key);
        if (complete || was !== key) {
          payload[name] = section.value;
          changes.set(name, { kind: "whole", set: key });
        }
        continue;
      }
      const was = before.get(name);
      const prior = was instanceof Map ? was : new Map<string, Row>();
      const rows = new Map<string, Row>();
      const set = new Map<string, Row>();
      const updates = new Map<string, Update>();
      const changed: unknown[] = [];
      const updated: unknown[] = [];
      if (section.kind === "facts") {
        for (const row of section.rows) {
          const facts = factsOf(row.value);
          rows.set(row.id, facts);
          const held = complete ? undefined : prior.get(row.id);
          if (!(held instanceof Map)) {
            set.set(row.id, facts);
            changed.push(row.value);
            continue;
          }
          const moved = [...facts].filter(([name, key]) => held.get(name) !== key);
          const gone = [...held.keys()].filter((name) => !facts.has(name));
          if (moved.length === 0 && gone.length === 0) continue;
          const sent = new Map(
            [...facts].filter(
              ([name, key]) => section.names.includes(name) || held.get(name) !== key,
            ),
          );
          updates.set(row.id, { set: sent, gone });
          updated.push({
            ...Object.fromEntries([...sent.keys()].map((name) => [name, row.value[name]])),
            ...(gone.length > 0 ? { gone } : {}),
          });
        }
      } else {
        for (const row of section.rows) {
          const key = stable(row.same ?? row.value);
          rows.set(row.id, key);
          if (!complete && prior.get(row.id) === key) continue;
          set.set(row.id, key);
          changed.push(row.value);
        }
      }
      const removed = complete ? [] : [...prior.keys()].filter((id) => !rows.has(id));
      view.set(name, rows);
      if (complete) {
        if (changed.length > 0) payload[name] = changed;
      } else if (changed.length > 0 || updated.length > 0 || removed.length > 0) {
        payload[name] = {
          ...(changed.length > 0 ? { changed } : {}),
          ...(updated.length > 0 ? { updated } : {}),
          ...(removed.length > 0 ? { removed } : {}),
        };
      }
      changes.set(name, { kind: "rows", set, updated: updates, removed });
    }
    // A section the model holds that this render does not name at all is gone.
    if (!complete) {
      for (const [name, was] of before) {
        if (name in sections) continue;
        if (was instanceof Map) {
          if (was.size === 0) continue;
          payload[name] = { removed: [...was.keys()] };
          changes.set(name, { kind: "rows", set: new Map(), removed: [...was.keys()] });
        } else {
          removedSections.push(name);
          changes.set(name, { kind: "whole", removed: true });
        }
      }
    }
    if (removedSections.length > 0) payload.removed_sections = removedSections;
    return { payload, complete, offer: { complete, view, changes } };
  }

  /** The built context's body went out (or may): remember it for its read. */
  offer(body: string, offer: Omit<Offer, "onRead">, onRead?: () => void): void {
    this.offers.delete(body);
    this.offers.set(body, { ...offer, ...(onRead ? { onRead } : {}) });
    while (this.offers.size > OFFERS_KEPT) {
      const oldest = this.offers.keys().next().value;
      if (oldest === undefined) break;
      this.offers.delete(oldest);
    }
  }

  /** An exact input was sent: the contexts it carries count once its read is witnessed. */
  expect(framedText: string): void {
    const carried = [...this.offers].filter(([body]) => framedText.includes(body));
    if (carried.length === 0) return;
    const sha = sha256(framedText);
    this.expected.set(sha, [...(this.expected.get(sha) ?? []), ...carried.map(([, o]) => o)]);
    while (this.expected.size > OFFERS_KEPT) {
      const oldest = this.expected.keys().next().value;
      if (oldest === undefined) break;
      this.expected.delete(oldest);
    }
  }

  /** The backend read the input with this digest: the model now holds what it carried. */
  read(textSha256: string): void {
    const offers = this.expected.get(textSha256);
    if (!offers) return;
    this.expected.delete(textSha256);
    for (const offer of offers) {
      if (offer.complete) this.view = cloneView(offer.view);
      else if (this.view) applyChanges(this.view, offer.changes);
      // A change read after a reset is not a view: the next input stays complete.
      offer.onRead?.();
    }
  }
}

function applyChanges(view: View, changes: Map<string, Change>): void {
  for (const [name, change] of changes) {
    if (change.kind === "whole") {
      if (change.removed) view.delete(name);
      else if (change.set !== undefined) view.set(name, change.set);
      continue;
    }
    const was = view.get(name);
    const rows = was instanceof Map ? was : new Map<string, Row>();
    for (const id of change.removed) rows.delete(id);
    for (const [id, row] of change.set) rows.set(id, row);
    for (const [id, update] of change.updated ?? []) {
      // Read after the row went: part of a row is no row, and the next input sends it whole.
      const held = rows.get(id);
      if (!(held instanceof Map)) continue;
      // A new map each time: an offer's facts are shared with the view it was built from.
      const facts = new Map(held);
      for (const name of update.gone) facts.delete(name);
      for (const [name, key] of update.set) facts.set(name, key);
      rows.set(id, facts);
    }
    view.set(name, rows);
  }
}

function cloneView(view: View): View {
  return new Map(
    [...view].map(([name, value]) => [name, value instanceof Map ? new Map(value) : value]),
  );
}

/** A field with no value never reaches the model, so it is no fact of the row. */
function factsOf(value: Readonly<Record<string, unknown>>): Facts {
  return new Map(
    Object.entries(value)
      .filter(([, fact]) => fact !== undefined)
      .map(([name, fact]) => [name, stable(fact)]),
  );
}

/** Key order never makes a row look changed. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
