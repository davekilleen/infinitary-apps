/** The id each row section keys its rows by, as the first mate renders them. */
const ROW_IDS: Record<string, string> = {
  repos: "repo_id",
  crew: "task_id",
  open_cards: "card_id",
  schedules: "id",
  quota: "id",
  firstmate_tasks: "task_id",
  open_asks: "ask_id",
};

/** Facts of one input alone: the next input's own replace them, or they are gone. */
const TURN_ONLY = [
  "delivery",
  "as_of",
  "knowledge",
  "captain_resolutions",
  "thread_activity",
  "visible_card_hint",
  "about",
  "project_filter",
  "recovery",
];

export type Fold = Record<string, unknown>;

/**
 * Apply one served context to what the model holds (INF-1712,
 * docs/orchestrator-contract.md "What a context carries"): a complete one
 * replaces it; changes replace rows by id, merge the facts of updated rows,
 * drop removed ids and sections, and replace whole sections. The one reader
 * every test uses, so none disagrees with another over a section left out.
 */
export function foldContext(held: Fold, context: Fold): Fold {
  if (String(context.delivery ?? "").startsWith("complete")) return { ...context };
  const next: Fold = Object.fromEntries(
    Object.entries(held).filter(([name]) => !TURN_ONLY.includes(name)),
  );
  for (const name of (context.removed_sections as string[] | undefined) ?? []) delete next[name];
  for (const [name, value] of Object.entries(context)) {
    if (name === "removed_sections") continue;
    const id = ROW_IDS[name];
    const change = value as { changed?: Fold[]; updated?: Fold[]; removed?: string[] } | undefined;
    if (!id || Array.isArray(value) || !change || typeof change !== "object") {
      next[name] = value;
      continue;
    }
    const rows = ((next[name] as Fold[] | undefined) ?? []).filter(
      (row) => !change.removed?.includes(String(row[id])),
    );
    for (const row of change.changed ?? []) {
      const at = rows.findIndex((held) => held[id] === row[id]);
      if (at >= 0) rows[at] = row;
      else rows.push(row);
    }
    for (const update of change.updated ?? []) {
      const at = rows.findIndex((held) => held[id] === update[id]);
      // As the served words say: read after the row went, it is no row.
      if (at < 0) continue;
      const { gone = [], ...facts } = update;
      const kept = Object.entries(rows[at] as Fold).filter(
        ([fact]) => !(gone as string[]).includes(fact),
      );
      rows[at] = { ...Object.fromEntries(kept), ...facts };
    }
    next[name] = rows;
  }
  return next;
}
