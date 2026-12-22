import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ContextDelivery, type ContextSection } from "./contextDelivery";

/**
 * INF-1712 (the captain's "a wake carries only what changed"): a model
 * context reads the saved facts whole once, then only what changed, and its
 * view moves only when the backend witnesses the read.
 */

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const crew = (rows: Array<{ task_id: string; status: string }>): ContextSection => ({
  kind: "rows",
  rows: rows.map((row) => ({ id: row.task_id, value: row })),
});

/** A crew section sent by fact, as the first mate sends its own. */
const byFact = (rows: Array<Record<string, unknown> & { task_id: string }>): ContextSection => ({
  kind: "facts",
  names: ["task_id", "key"],
  rows: rows.map((row) => ({ id: row.task_id, value: row })),
});

type Held = Map<string, Record<string, unknown>>;

/** Read a served crew section as `DELIVERY_COMPLETE` tells the model to: what it then holds. */
function readCrew(held: Held, payload: Record<string, unknown>): Held {
  type Sent = Record<string, unknown> & { task_id: string; gone?: string[] };
  const crew = payload.crew as
    | Sent[]
    | { changed?: Sent[]; updated?: Sent[]; removed?: string[] }
    | undefined;
  if (Array.isArray(crew)) return new Map(crew.map((row) => [row.task_id, row]));
  const next = new Map(held);
  for (const id of crew?.removed ?? []) next.delete(id);
  for (const row of crew?.changed ?? []) next.set(row.task_id, row);
  for (const { gone = [], ...facts } of crew?.updated ?? []) {
    const base = next.get(facts.task_id);
    if (!base) continue;
    const row = { ...base, ...facts };
    next.set(
      facts.task_id,
      Object.fromEntries(Object.entries(row).filter(([k]) => !gone.includes(k))),
    );
  }
  return next;
}

/** Serve one context the way the first mate does, and say whether the model read it. */
function serve(
  delivery: ContextDelivery,
  sections: Record<string, ContextSection>,
  read = true,
): Record<string, unknown> {
  const rendered = delivery.render(sections);
  const body = JSON.stringify(rendered.payload);
  delivery.offer(body, rendered.offer);
  const framed = `[context]\n${body}\n[user]\nwords`;
  delivery.expect(framed);
  if (read) delivery.read(sha(framed));
  return rendered.payload;
}

describe("ContextDelivery", () => {
  it("serves every section once, then nothing for an unchanged wake", () => {
    const delivery = new ContextDelivery();
    const sections = {
      crew: crew([{ task_id: "t1", status: "running" }]),
      directions: { kind: "whole", value: "Always squash." } as const,
    };
    expect(serve(delivery, sections)).toEqual({
      crew: [{ task_id: "t1", status: "running" }],
      directions: "Always squash.",
    });
    expect(serve(delivery, sections)).toEqual({});
  });

  it("serves one changed row as one update, and names removals until the set is empty", () => {
    const delivery = new ContextDelivery();
    serve(delivery, {
      crew: crew([
        { task_id: "t1", status: "running" },
        { task_id: "t2", status: "idle" },
      ]),
    });
    expect(
      serve(delivery, {
        crew: crew([
          { task_id: "t1", status: "idle" },
          { task_id: "t2", status: "idle" },
        ]),
      }),
    ).toEqual({ crew: { changed: [{ task_id: "t1", status: "idle" }] } });
    expect(serve(delivery, { crew: crew([{ task_id: "t1", status: "idle" }]) })).toEqual({
      crew: { removed: ["t2"] },
    });
    expect(serve(delivery, { crew: crew([]) })).toEqual({ crew: { removed: ["t1"] } });
    expect(serve(delivery, { crew: crew([]) })).toEqual({});
  });

  it("names a whole section that emptied, and serves a direction's new text", () => {
    const delivery = new ContextDelivery();
    serve(delivery, { directions: { kind: "whole", value: "Always squash." } });
    expect(serve(delivery, { directions: { kind: "whole", value: "Always rebase." } })).toEqual({
      directions: "Always rebase.",
    });
    expect(serve(delivery, { directions: { kind: "whole", value: undefined } })).toEqual({
      removed_sections: ["directions"],
    });
  });

  it("sends a change again while no read of it was witnessed", () => {
    const delivery = new ContextDelivery();
    serve(delivery, { crew: crew([{ task_id: "t1", status: "running" }]) });
    const moved = { crew: crew([{ task_id: "t1", status: "idle" }]) };
    expect(serve(delivery, moved, false)).toEqual({
      crew: { changed: [{ task_id: "t1", status: "idle" }] },
    });
    expect(serve(delivery, moved)).toEqual({
      crew: { changed: [{ task_id: "t1", status: "idle" }] },
    });
    expect(serve(delivery, moved)).toEqual({});
  });

  it("applies two inputs built before either was read in the order they were read", () => {
    const delivery = new ContextDelivery();
    serve(delivery, { quota: { kind: "whole", value: "62%" } });
    // A turn's input and a steer, both built from the same view.
    const first = delivery.render({ quota: { kind: "whole", value: "40%" } });
    const firstBody = JSON.stringify(first.payload);
    delivery.offer(firstBody, first.offer);
    const second = delivery.render({ quota: { kind: "whole", value: "62%" } });
    expect(second.payload).toEqual({});
    const secondBody = `${JSON.stringify(second.payload)} steer`;
    delivery.offer(secondBody, second.offer);
    delivery.expect(`a ${firstBody}`);
    delivery.expect(`b ${secondBody}`);
    delivery.read(sha(`a ${firstBody}`));
    delivery.read(sha(`b ${secondBody}`));
    // The model read 40% last; the value is 62% now, so it goes again.
    expect(serve(delivery, { quota: { kind: "whole", value: "62%" } })).toEqual({
      quota: "62%",
    });
  });

  it("serves everything again after a reset, and ignores a read of an input built before it", () => {
    const delivery = new ContextDelivery();
    const sections = { crew: crew([{ task_id: "t1", status: "running" }]) };
    serve(delivery, sections);
    const stale = delivery.render({ crew: crew([{ task_id: "t1", status: "idle" }]) });
    const staleBody = JSON.stringify(stale.payload);
    delivery.offer(staleBody, stale.offer);
    delivery.expect(staleBody);
    delivery.reset();
    delivery.read(sha(staleBody));
    expect(delivery.completeNext).toBe(true);
    expect(serve(delivery, sections)).toEqual({ crew: [{ task_id: "t1", status: "running" }] });
  });

  // docs/orchestrator-contract.md, "What a context carries": a crew row goes by fact.
  it("sends only the facts of a row that changed, naming the row and the facts now gone", () => {
    const delivery = new ContextDelivery();
    const allowed = ["card-1: Print one test page on the spare printer."];
    const row = {
      task_id: "t1",
      key: "SHOP-1",
      status: "running",
      gate: "waits on checks",
      allowed,
    };
    serve(delivery, { crew: byFact([row]) });
    expect(serve(delivery, { crew: byFact([{ ...row, status: "idle" }]) })).toEqual({
      crew: { updated: [{ task_id: "t1", key: "SHOP-1", status: "idle" }] },
    });
    const { gate: _gate, ...open } = { ...row, status: "idle" };
    const joined = { task_id: "t2", key: "SHOP-2", status: "running" };
    expect(serve(delivery, { crew: byFact([open, joined]) })).toEqual({
      crew: {
        changed: [joined],
        updated: [{ task_id: "t1", key: "SHOP-1", gone: ["gate"] }],
      },
    });
    expect(serve(delivery, { crew: byFact([open, joined]) })).toEqual({});
  });

  it("brings a model that reads by fact back to the rows as they stand, whatever was read, unread or late", () => {
    const delivery = new ContextDelivery();
    let held: Held = new Map();
    let sent = 0;
    const byId = (rows: Held) =>
      [...rows.values()].toSorted((x, y) => (x.task_id === "a" ? -1 : y.task_id === "a" ? 1 : 0));
    const send = (rows: Parameters<typeof byFact>[0]) => {
      const { payload, offer } = delivery.render({ crew: byFact(rows) });
      const text = `${JSON.stringify(payload)} ${++sent}`;
      delivery.offer(text, offer);
      return () => {
        delivery.expect(text);
        delivery.read(sha(text));
        held = readCrew(held, payload);
      };
    };
    const a = { task_id: "a", status: "running", gate: "waits", job: "since nine" };
    const b = { task_id: "b", status: "idle" };
    send([a, b])();
    // An input nobody read, then two built from one view and read in the other order.
    send([{ ...a, status: "paused" }, b]);
    const first = send([{ task_id: "a", status: "idle" }, b]);
    const second = send([{ ...a, gate: "clear" }]);
    second();
    first();
    // What was read says gone, so nothing repeats it: the model must have dropped the gate itself.
    send([{ task_id: "a", status: "idle", job: "since nine" }, b])();
    expect(byId(held)).toEqual([
      { task_id: "a", status: "idle", job: "since nine" },
      { task_id: "b", status: "idle" },
    ]);
    // Read after a fold's complete context, an older update still lands on the model's rows.
    const late = send([{ ...a, job: "since ten" }, b]);
    delivery.reset();
    const complete = send([a, b]);
    complete();
    late();
    // Sent and read again: it puts back the rows as it named them, not as later updates left them.
    complete();
    const now = [{ ...a, status: "idle", job: "since ten" }, b];
    send(now)();
    expect(byId(held)).toEqual([
      { task_id: "a", status: "idle", gate: "waits", job: "since ten" },
      { task_id: "b", status: "idle" },
    ]);
    expect(delivery.render({ crew: byFact(now) }).payload).toEqual({});
  });

  // An update is part of a row, so one read after the row went must not bring the task back.
  it.each([
    ["the facts that changed", { task_id: "a", status: "idle", gate: "waits" }, { status: "idle" }],
    ["only facts now gone", { task_id: "a", status: "running" }, { gone: ["gate"] }],
  ])("drops an update with %s read after its row was removed", (_shape, moved, sent) => {
    const delivery = new ContextDelivery();
    const b = { task_id: "b", status: "idle" };
    serve(delivery, {
      crew: byFact([{ task_id: "a", status: "running", gate: "waits" }, b]),
    });
    const late = delivery.render({ crew: byFact([moved, b]) });
    expect(late.payload).toEqual({ crew: { updated: [{ task_id: "a", ...sent }] } });
    const lateText = JSON.stringify(late.payload);
    delivery.offer(lateText, late.offer);
    delivery.expect(lateText);
    expect(serve(delivery, { crew: byFact([b]) })).toEqual({ crew: { removed: ["a"] } });
    delivery.read(sha(lateText));
    expect(serve(delivery, { crew: byFact([b]) })).toEqual({});
    // Open again: the whole row goes, since the model holds none of it.
    expect(serve(delivery, { crew: byFact([moved, b]) })).toEqual({ crew: { changed: [moved] } });
  });

  it("calls an input's read hook only once its read is witnessed", () => {
    const delivery = new ContextDelivery();
    const rendered = delivery.render({ quota: { kind: "whole", value: "62%" } });
    const body = JSON.stringify(rendered.payload);
    let reads = 0;
    delivery.offer(body, rendered.offer, () => {
      reads += 1;
    });
    delivery.expect(body);
    expect(reads).toBe(0);
    delivery.read(sha(body));
    expect(reads).toBe(1);
  });
});
