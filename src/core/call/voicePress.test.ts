import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type { NovaEvent } from "../pi/bedrockVoice";
import { MARKING_INSTRUCTIONS, MOVING_CALL_SETUP } from "../prompts/liveVoiceCall";
import { openGptLiveVoice } from "./gptLiveVoice";
import { openNovaVoice } from "./novaVoice";
import {
  GROK_REALTIME,
  OPENAI_REALTIME,
  openGeminiVoice,
  openRealtimeVoice,
  openSocket,
  toolCalled,
  type VoiceEvents,
  type VoiceSession,
  XAI_REALTIME,
} from "./voiceSession";
import { VoiceStandIn } from "./voiceStandIn";

/**
 * INF-15533's approved plan, part voice-card-moves: "Add a second voice tool,
 * press, beside work, in every adapter that calls tools (Grok Voice, Gemini,
 * GPT-Realtime, Nova Sonic, Grok through OpenRouter) ... GPT-Live calls no
 * tool and keeps talking only." Each adapter runs against a stand-in, so this
 * shows what the app offers and how it reads a press, never whether a real
 * voice presses.
 */

type Pressed = { id: string; move: string; card?: string };

let session: VoiceSession | undefined;
let pressed: Pressed[];
let work: { id: string; request: string }[];

const events = (): VoiceEvents => ({
  audio: () => {},
  cut: () => {},
  heard: () => {},
  said: () => {},
  work: (call) => work.push(call),
  press: (call) => pressed.push(call),
  usage: () => {},
  closed: () => {},
});

beforeEach(() => {
  pressed = [];
  work = [];
});

afterEach(() => {
  session?.close();
  session = undefined;
});

describe.each([
  ["Grok Voice at xAI", XAI_REALTIME],
  ["Grok Voice through OpenRouter", GROK_REALTIME],
  ["GPT-Realtime", OPENAI_REALTIME],
])("%s", (_name, dialect) => {
  let standIn: VoiceStandIn;
  let url: string;

  beforeEach(async () => {
    standIn = new VoiceStandIn();
    url = await standIn.start();
  });

  afterEach(async () => {
    await standIn.stop();
  });

  it("offers press beside work and reads a press as a move, a work call as work", async () => {
    session = await openRealtimeVoice({
      socket: openSocket(url, {}),
      dialect,
      setup: MOVING_CALL_SETUP,
      events: events(),
    });
    expect(standIn.tools()).toEqual(["work", "press"]);

    const press = standIn.press("cards.go-to", "release note");
    await vi.waitFor(() => expect(pressed).toHaveLength(1), { timeout: 4_000 });
    expect(pressed[0]).toEqual({ id: press, move: "cards.go-to", card: "release note" });

    standIn.askForWork("Merge it.");
    await vi.waitFor(() => expect(work).toHaveLength(1), { timeout: 4_000 });
    expect(work[0]?.request).toBe("Merge it.");
    expect(pressed).toHaveLength(1);
  });
});

describe("Gemini Live", () => {
  let server: WebSocketServer;
  let setups: Record<string, unknown>[];
  let sent: Record<string, unknown>[];
  let client: WebSocket | undefined;
  let gemini: string;

  beforeEach(async () => {
    setups = [];
    sent = [];
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    server.on("connection", (socket) => {
      client = socket;
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as { setup?: Record<string, unknown> };
        sent.push(message);
        if (!message.setup) return;
        setups.push(message.setup);
        socket.send(JSON.stringify({ setupComplete: {} }));
      });
    });
    gemini = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`;
  });

  afterEach(async () => {
    for (const one of server.clients) one.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("declares press beside work, reads a press as a move and answers it under press's name", async () => {
    session = await openGeminiVoice({
      url: gemini,
      model: "gemini-live",
      token: "one-session-token",
      setup: MOVING_CALL_SETUP,
      events: events(),
    });
    const tools = (setups[0]?.tools ?? []) as { functionDeclarations: { name: string }[] }[];
    const declared = tools[0]?.functionDeclarations.map((tool) => tool.name);
    expect(declared).toEqual(["work", "press"]);

    client?.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [{ id: "g-1", name: "press", args: { move: "message.scroll-card-down" } }],
        },
      }),
    );
    await vi.waitFor(() => expect(pressed).toHaveLength(1), { timeout: 4_000 });
    expect(pressed[0]).toEqual({ id: "g-1", move: "message.scroll-card-down" });
    expect(work).toEqual([]);

    session.sendResult("g-1", "Done: scroll the card down.", true);
    await vi.waitFor(() => expect(sent.some((message) => message.toolResponse)).toBe(true));
    const response = sent.find((message) => message.toolResponse)?.toolResponse as {
      functionResponses: { id: string; name: string }[];
    };
    expect(response.functionResponses[0]).toMatchObject({ id: "g-1", name: "press" });
  });
});

describe("Nova Sonic", () => {
  it("declares press beside work and reads a press as a move", async () => {
    const told: NovaEvent[] = [];
    let answer: (event: NovaEvent) => void = () => {};
    session = await openNovaVoice({
      setup: MOVING_CALL_SETUP,
      events: events(),
      connect: async (outgoing) => {
        void (async () => {
          for await (const event of outgoing) told.push(event);
        })();
        const answers: NovaEvent[] = [];
        let wake = () => {};
        answer = (event) => {
          answers.push(event);
          wake();
        };
        return (async function* () {
          for (;;) {
            const next = answers.shift();
            if (next) yield next;
            else
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
          }
        })();
      },
    });
    await vi.waitFor(() => expect(told.some((event) => event.promptStart)).toBe(true));
    const start = told.find((event) => event.promptStart)?.promptStart as {
      toolConfiguration: { tools: { toolSpec: { name: string } }[] };
    };
    expect(start.toolConfiguration.tools.map((tool) => tool.toolSpec.name)).toEqual([
      "work",
      "press",
    ]);

    answer({
      toolUse: {
        toolUseId: "nova-1",
        toolName: "press",
        content: JSON.stringify({ move: "cards.minimize" }),
      },
    });
    await vi.waitFor(() => expect(pressed).toHaveLength(1), { timeout: 4_000 });
    expect(pressed[0]).toEqual({ id: "nova-1", move: "cards.minimize" });
    expect(work).toEqual([]);
  });
});

describe("GPT-Live", () => {
  it("offers no tool and is told only to talk and mark, never to press", async () => {
    const standIn = new VoiceStandIn();
    await standIn.start();
    try {
      session = await openGptLiveVoice({
        socket: openSocket(`${standIn.openAi}/live/sessions`, {}),
        model: "gpt-live-1.1",
        setup: MOVING_CALL_SETUP,
        events: events(),
      });
      const start = standIn.received.find((message) => message.type === "session.start");
      const opened = start?.session as Record<string, unknown>;
      expect(opened.tools).toBeUndefined();
      expect(String(opened.instructions)).toBe(MARKING_INSTRUCTIONS);
    } finally {
      session?.close();
      session = undefined;
      await standIn.stop();
    }
  });
});

// OpenAI's Realtime reference lists no function name on response.function_call_arguments.done.
describe("a call whose event names no tool", () => {
  it("is a press when it carries a move and no request, otherwise work", () => {
    toolCalled(MOVING_CALL_SETUP, events(), { id: "a", args: { move: "cards.next" } });
    toolCalled(MOVING_CALL_SETUP, events(), { id: "b", args: { request: "Merge it." } });
    expect(pressed).toEqual([{ id: "a", move: "cards.next" }]);
    expect(work).toEqual([{ id: "b", request: "Merge it." }]);
  });
});

/**
 * INF-15545, part voice-picks-buttons: the voice answers the card in front
 * with the same press tool, says the button as it presses, asks when unsure
 * which one, and leaves a button held for the captain's click to them.
 */
describe("answering the card in front", () => {
  it("carries what an act on the card names, and nothing it left out", () => {
    toolCalled(MOVING_CALL_SETUP, events(), {
      id: "c",
      name: "press",
      args: { move: "card.press", button: "ship", version: "offer-1/life-1" },
    });
    toolCalled(MOVING_CALL_SETUP, events(), {
      id: "d",
      name: "press",
      args: { move: "card.pick", question: "day", value: "" },
    });
    expect(pressed).toEqual([
      { id: "c", move: "card.press", button: "ship", version: "offer-1/life-1" },
      { id: "d", move: "card.pick", question: "day", value: "" },
    ]);
  });

  it("tells the voice to answer by press, say the button of a press that runs, ask when unsure and leave click-only buttons to the click", () => {
    const instructions = MOVING_CALL_SETUP.instructions;
    expect(instructions).toContain(
      "to answer the card in front of the captain, call press, never work",
    );
    expect(instructions).toContain(
      'Say the button\'s words as a press runs, such as "Pressing Ship it.", for a button pressed at once or confirmed.',
    );
    expect(instructions).toContain(
      "When you are unsure which button, option or question the captain means, ask before you press or pick.",
    );
    expect(instructions).toContain(
      "When the captain asks for it, call press with card.press at once, before you say anything about it",
    );
    expect(instructions).toContain(
      'A button marked "stays the captain\'s click" is never pressed by voice',
    );
    const press = MOVING_CALL_SETUP.tools.find((tool) => tool.name === "press");
    expect(press?.parameters.move?.options).toEqual(
      expect.arrayContaining(["card.pick", "card.type", "card.press", "card.reply"]),
    );
  });
});
