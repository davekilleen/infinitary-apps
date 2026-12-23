import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type InputGate, startInputGate } from "../scripts/evals/inputGate.ts";
import { hostEnv } from "../src/core/hostEnv.ts";
import { writeMockClaudeClient } from "./e2e/mockClaudeClient.ts";
import {
  finishAnthropicStream,
  writeAnthropicEvent,
  writeAnthropicText,
  writeAnthropicToolUse,
} from "./helpers/anthropicDialect.ts";
import { scratchDir } from "./helpers/scratchDirs.ts";

// Intent: the approved paired comparison's input ceiling holds before every request a real Claude
// client makes leaves the computer, its own side calls included, while the client sends what it
// sends on its first-party route (INF-16004's goal: "enforce a fresh, cache-read and cache-write
// input ceiling before dispatch, including client-owned auxiliary calls, without changing the
// plain comparison prompt"). The client is the SDK's co-released one, boxed with a dummy
// subscription token; the API is a stand-in behind the gate.

type Seen = {
  path: string;
  headers: IncomingHttpHeaders;
  bytes: Buffer;
  raw: string;
  body: Record<string, unknown>;
};

const MAIN = "claude-opus-5-5";
// The first main request reads 750: fresh, cache read and cache write together.
const FIRST_USAGE = {
  input_tokens: 10,
  cache_read_input_tokens: 400,
  cache_creation_input_tokens: 340,
};
const SIDE_USAGE = { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
// A main request's bound is 300, or 600 with the server-side fallback to Opus 4.8 the co-released
// client asks for: either fits a fresh run of 1000 beside a side call's 50, and neither fits after 750.
const CEILING = 1000;
const WINDOWS = {
  [MAIN]: 300,
  "claude-opus-4-8": 300,
  "claude-haiku-5-5": 50,
  "claude-sonnet-5-5": 50,
};

let gate: InputGate;
const seen: Seen[] = [];
let closeApi: () => Promise<void>;
const messages: { type?: string }[] = [];

function start(res: ServerResponse, n: number, model: string, usage: Record<string, number>) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  writeAnthropicEvent(res, "message_start", {
    type: "message_start",
    message: {
      id: `msg_gate_${n}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      usage: { ...usage, output_tokens: 0 },
    },
  });
}

beforeAll(async () => {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const raw = bytes.toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // Not JSON: the client's settings and bootstrap reads.
      }
      const path = new URL(req.url ?? "/", "http://stand-in").pathname;
      seen.push({ path, headers: req.headers, bytes, raw, body });
      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"not_found_error","message":"Not found"}}');
        return;
      }
      const n = seen.length;
      const model = String(body.model);
      const main = model === MAIN && Array.isArray(body.tools) && body.tools.length > 0;
      if (!main) {
        start(res, n, model, SIDE_USAGE);
        writeAnthropicText(res, 0, body.output_config ? '{"title":"Say hi"}' : "ok");
        finishAnthropicStream(res, "end_turn", 3);
        return;
      }
      start(res, n, model, FIRST_USAGE);
      writeAnthropicToolUse(res, 0, {
        id: `toolu_gate_${n}`,
        name: "Bash",
        args: { command: "echo gate-tool-output", description: "Print a word" },
      });
      finishAnthropicStream(res, "tool_use", 12);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closeApi = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  gate = await startInputGate({
    ceiling: CEILING,
    scratch: scratchDir("input-gate-client-"),
    upstream: origin,
    windows: WINDOWS,
    otherHosts: "refuse",
  });
  const home = scratchDir("input-gate-home-");
  const launcher = writeMockClaudeClient(home, {
    turns: {
      proxy: { url: gate.env.HTTPS_PROXY, ca: gate.env.NODE_EXTRA_CA_CERTS },
      credential: "subscription",
      maxRetries: 0,
    },
  });
  const project = join(home, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "CLAUDE.md"),
    "# Sample project\n\nRun `npm test` before committing.\n",
  );
  // The client's own print mode runs the claude_code preset with nothing appended, as the plain
  // side of the comparison does; the box's launcher passes a run on only with these two flags.
  const client = spawn(
    launcher,
    [
      "-p",
      "Run `echo gate-tool-output`, then reply with the word hi.",
      "--input-format",
      "text",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      MAIN,
      "--max-turns",
      "4",
      "--setting-sources",
      "project",
      "--permission-mode",
      "bypassPermissions",
    ],
    { cwd: project, env: hostEnv({ HOME: home }), stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let errors = "";
  client.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  client.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((resolve) => client.on("close", resolve));
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line) as { type?: string });
    } catch {
      messages.push({ type: `unparsed: ${line.slice(0, 200)}` });
    }
  }
  if (!messages.some((message) => message.type === "result")) {
    throw new Error(`the client ended with ${code} and no result: ${errors.slice(0, 2000)}`);
  }
}, 35_000);

afterAll(async () => {
  await gate?.close();
  await closeApi?.();
});

describe("a boxed Claude client behind the input gate", () => {
  it("sends every Messages request, side calls included, through the gate", () => {
    const forwarded = gate.requests().filter((request) => request.kind !== "refused");
    expect(seen.map((request) => request.path).sort()).toEqual(
      forwarded.map((request) => request.path).sort(),
    );
    expect(seen.map((request) => request.bytes.length).sort()).toEqual(
      forwarded.map((request) => request.bytes).sort(),
    );
    // Each answer's message id names the stand-in's request; the gate read every one back.
    const metered = gate.requests().filter((request) => request.kind === "metered");
    expect(metered.map((request) => request.messageId).sort()).toEqual(
      seen
        .flatMap((request, i) => (request.path === "/v1/messages" ? [`msg_gate_${i + 1}`] : []))
        .sort(),
    );
    expect(gate.otherConnections()).toEqual([]);
  });

  it("keeps the main request that could pass the ceiling from the API", () => {
    const refusal = gate.requests().find((request) => request.kind === "refused");
    expect(refusal).toMatchObject({ kind: "refused", reason: "ceiling", model: MAIN });
    // The refused request carried the tool's result; the stand-in never saw it.
    expect(
      seen.some(
        (request) =>
          request.raw.includes("gate-tool-output\\n") || request.raw.includes('"tool_result"'),
      ),
    ).toBe(false);
    const result = messages.find((message) => message.type === "result");
    expect(result).toBeDefined();
    expect(JSON.stringify(result)).toContain("input gate kept this request back");
  });

  it("counts fresh, cache-read and cache-write input of every admitted request and never passes the ceiling", () => {
    const metered = gate.requests().filter((request) => request.kind === "metered");
    const sides = metered.filter((request) => request.model !== MAIN).length;
    const totals = gate.totals();
    expect(totals.counted).toBe(750 + 20 * sides);
    expect(totals.reserved).toBe(0);
    expect(totals.counted).toBeLessThanOrEqual(CEILING);
    expect(totals.closedBy).toBe("ceiling");
  });

  it("leaves the client on its first-party route", () => {
    // With a gateway address the client reads no first-party settings and asks for no server-side fallback.
    expect(seen.map((request) => request.path)).toContain("/api/claude_code/settings");
    const main = seen.find((request) => request.body.model === MAIN);
    expect(main?.body).toHaveProperty("fallbacks");
  });
});
