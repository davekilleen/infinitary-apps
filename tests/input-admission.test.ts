import { describe, expect, it } from "vitest";
import {
  InputAdmission,
  type InputUsage,
  inputBound,
  readAnswer,
  type Settlement,
} from "../scripts/evals/inputAdmission.ts";

// Intent: the approved paired comparison's hard input ceiling, counted fresh plus cache read plus
// cache write, must hold before a request starts, the client's side calls included (INF-16004's
// goal, from INF-15999's approved plan: "40M input tokens ... capped run unsolved and its spend counts").

type Outcome = "full" | "less" | "unread" | "upstream-error";
type Event = { request: number; step: "start" | "end" };

/** Every order of `count` requests' starts and ends in which each request starts before it ends. */
function interleavings(count: number): Event[][] {
  const orders: Event[][] = [];
  const walk = (order: Event[], started: Set<number>, ended: Set<number>) => {
    if (ended.size === count) {
      orders.push(order);
      return;
    }
    for (let request = 0; request < count; request += 1) {
      if (!started.has(request))
        walk([...order, { request, step: "start" }], new Set([...started, request]), ended);
      else if (!ended.has(request))
        walk([...order, { request, step: "end" }], started, new Set([...ended, request]));
    }
  };
  walk([], new Set(), new Set());
  return orders;
}

function product<T>(choices: readonly T[], length: number): T[][] {
  if (length === 0) return [[]];
  return product(choices, length - 1).flatMap((rest) => choices.map((choice) => [...rest, choice]));
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at ${index}`);
  return item;
}

/** A reading of `total` tokens spread over all three counters, so each one has to be counted. */
function usageOf(total: number): InputUsage {
  const fresh = Math.floor(total / 3);
  const cacheRead = Math.floor(total / 3);
  return { fresh, cacheRead, cacheWrite: total - fresh - cacheRead };
}

describe("the input gate's admission", () => {
  it("never lets admitted input pass the ceiling, and refuses only what would pass it or follows a refusal", () => {
    const ceiling = 10;
    const bounds = [1, 4, 6];
    const outcomes: Outcome[] = ["full", "less", "unread", "upstream-error"];
    const orders = interleavings(3);
    expect(orders).toHaveLength(90);
    let cases = 0;
    // Plain comparisons in the loop, one expect at the end: 155,520 cases of expect calls take seconds.
    const faults: string[] = [];
    for (const order of orders) {
      for (const sizes of product(bounds, 3)) {
        for (const ends of product(outcomes, 3)) {
          cases += 1;
          const admission = new InputAdmission(ceiling);
          const ids = new Map<number, number>();
          // The rule's own count, kept by the test from the bounds and readings it chose.
          let counted = 0;
          const running = new Map<number, number>();
          let refusedEarlier = false;
          const where = () => `order ${JSON.stringify(order)}, bounds ${sizes}, ends ${ends}`;
          for (const event of order) {
            const bound = at(sizes, event.request);
            if (event.step === "start") {
              const fits =
                counted + [...running.values()].reduce((a, b) => a + b, 0) + bound <= ceiling;
              const result = admission.admit({ tokens: bound });
              if (result.admitted) {
                if (!fits)
                  faults.push(`admitted request ${event.request} that does not fit: ${where()}`);
                if (refusedEarlier)
                  faults.push(`admitted request ${event.request} after a refusal: ${where()}`);
                ids.set(event.request, result.id);
                running.set(event.request, bound);
              } else {
                if (!refusedEarlier && fits)
                  faults.push(`refused request ${event.request} that fits: ${where()}`);
                refusedEarlier = true;
              }
            } else {
              const id = ids.get(event.request);
              if (id === undefined) continue;
              const outcome = at(ends, event.request);
              const settlement: Settlement =
                outcome === "full"
                  ? { kind: "usage", usage: usageOf(bound) }
                  : outcome === "less"
                    ? { kind: "usage", usage: usageOf(bound - 1) }
                    : { kind: outcome };
              admission.settle(id, settlement);
              running.delete(event.request);
              counted +=
                outcome === "full" || outcome === "unread"
                  ? bound
                  : outcome === "less"
                    ? bound - 1
                    : 0;
            }
            const reserved = [...running.values()].reduce((a, b) => a + b, 0);
            if (counted + reserved > ceiling)
              faults.push(`${counted + reserved} let through past ${ceiling}: ${where()}`);
            const totals = admission.totals();
            if (totals.counted !== counted || totals.reserved !== reserved) {
              faults.push(
                `totals ${totals.counted}+${totals.reserved}, expected ${counted}+${reserved}: ${where()}`,
              );
            }
          }
        }
      }
    }
    expect(faults.slice(0, 5)).toEqual([]);
    expect(cases).toBe(90 * 27 * 64);
  });

  it("counts a reading that passed its bound and says so", () => {
    const admission = new InputAdmission(100);
    const result = admission.admit({ tokens: 10 });
    if (!result.admitted) throw new Error("refused");
    expect(
      admission.settle(result.id, {
        kind: "usage",
        usage: { fresh: 5, cacheRead: 7, cacheWrite: 1 },
      }),
    ).toBe(13);
    expect(admission.totals()).toMatchObject({ counted: 13, overBound: 1 });
  });

  it("names the reason of the refusal that closed the run", () => {
    const admission = new InputAdmission(10);
    expect(admission.admit({ refused: "unknown-model" })).toEqual({
      admitted: false,
      reason: "unknown-model",
    });
    expect(admission.admit({ tokens: 1 })).toEqual({ admitted: false, reason: "closed" });
    expect(admission.totals()).toMatchObject({
      refused: 2,
      admitted: 0,
      closedBy: "unknown-model",
    });
  });
});

describe("a Messages request's input bound", () => {
  const windows = { "claude-opus-5-5": 1000, "claude-haiku-5-5": 300, "claude-sonnet-5": 2000 };
  const tools = [
    { name: "Bash", description: "Run a command", input_schema: { type: "object" } },
    { type: "custom", name: "Read", input_schema: { type: "object" } },
    { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
  ];

  it("is the model's window when only the client runs tools", () => {
    expect(inputBound({ model: "claude-haiku-5-5", tools, messages: [] }, windows)).toEqual({
      tokens: 300,
    });
  });

  it("adds a sampling step for each use a server-side tool allows", () => {
    const body = {
      model: "claude-opus-5-5",
      tools: [...tools, { type: "web_search_20260318", name: "web_search", max_uses: 8 }],
    };
    expect(inputBound(body, windows)).toEqual({ tokens: 9000 });
  });

  it("adds an attempt per fallback model at the widest window involved", () => {
    expect(
      inputBound({ model: "claude-opus-5-5", fallbacks: [{ model: "claude-sonnet-5" }] }, windows),
    ).toEqual({ tokens: 4000 });
    expect(inputBound({ model: "claude-haiku-5-5", fallbacks: "default" }, windows)).toEqual({
      tokens: 4000,
    });
  });

  it("refuses what nothing bounds", () => {
    expect(inputBound({ model: "claude-opus-9" }, windows)).toEqual({ refused: "unknown-model" });
    expect(
      inputBound({ model: "claude-opus-5-5", fallbacks: [{ model: "claude-opus-9" }] }, windows),
    ).toEqual({ refused: "unknown-model" });
    expect(
      inputBound(
        {
          model: "claude-opus-5-5",
          tools: [{ type: "code_execution_20260120", name: "code_execution" }],
        },
        windows,
      ),
    ).toEqual({
      refused: "unbounded-server-tool",
    });
    expect(
      inputBound(
        {
          model: "claude-opus-5-5",
          mcp_servers: [{ type: "url", url: "https://example.com/mcp", name: "x" }],
        },
        windows,
      ),
    ).toEqual({
      refused: "unbounded-server-tool",
    });
    expect(inputBound("not json", windows)).toEqual({ refused: "unreadable-request" });
    expect(inputBound({ messages: [] }, windows)).toEqual({ refused: "unreadable-request" });
  });
});

describe("reading what a Messages answer reports", () => {
  it("reads a stream's input from message_start and later counters from message_delta", () => {
    const stream = [
      "event: message_start",
      'data: {"type":"message_start","message":{"id":"msg_01Xs","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{"input_tokens":3,"cache_creation_input_tokens":4180,"cache_read_input_tokens":21350,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":4180},"output_tokens":1}}}',
      "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      "event: message_delta",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    expect(readAnswer(stream, true)).toEqual({
      usage: { fresh: 3, cacheRead: 21350, cacheWrite: 4180 },
      messageId: "msg_01Xs",
    });
  });

  it("takes the cumulative counters a server-side tool's message_delta reports", () => {
    const stream = [
      'data: {"type":"message_start","message":{"id":"msg_02","usage":{"input_tokens":900,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":5200,"cache_read_input_tokens":900,"output_tokens":300}}',
    ].join("\r\n");
    expect(readAnswer(stream, true).usage).toEqual({ fresh: 5200, cacheRead: 900, cacheWrite: 0 });
  });

  it("sums every attempt a server-side fallback reports", () => {
    const body = JSON.stringify({
      id: "msg_03",
      type: "message",
      usage: {
        input_tokens: 40,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        iterations: [
          {
            type: "message",
            input_tokens: 70,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 0,
          },
          {
            type: "fallback_message",
            input_tokens: 40,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 5,
          },
        ],
      },
    });
    expect(readAnswer(body, false)).toEqual({
      usage: { fresh: 110, cacheRead: 10, cacheWrite: 5 },
      messageId: "msg_03",
    });
  });

  it("reads nothing from an answer with no usage", () => {
    expect(
      readAnswer(
        '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
        false,
      ),
    ).toEqual({});
    expect(readAnswer("data: {not json", true)).toEqual({});
  });
});
