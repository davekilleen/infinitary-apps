import { EventEmitter } from "node:events";
import {
  RECOGNIZER_IDLE_MS,
  RECOGNIZER_LIMIT_MS,
  RecognizerError,
  recognizerPlaceFor,
} from "@shared/voiceRecognizer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeChild extends EventEmitter {
  sent: Array<{ id: number; type: string; audio?: Float32Array }> = [];
  postMessage = vi.fn((message: { id: number; type: string }) => this.sent.push(message));
  // Kept apart from kill(), which the app replaces with its own stop (src/main/host/stopWithoutWaiting.ts).
  ended = vi.fn(() => {
    this.emit("exit", 0);
    return true;
  });
  kill = () => this.ended();
  reply(index: number, data: Record<string, unknown>) {
    this.emit("message", { id: this.sent[index]?.id, ...data });
  }
}

const fixture = vi.hoisted(() => ({
  children: [] as FakeChild[],
  fork: vi.fn(),
}));
vi.mock("electron", () => ({ utilityProcess: { fork: fixture.fork } }));

import {
  createVoiceHelper,
  endsOnDictationOff,
  type VoiceHelperOptions,
  withFailuresLogged,
} from "./voiceHelper";

function forked(index: number): FakeChild {
  const child = fixture.children[index];
  if (!child) throw new Error(`No helper process ${index} was started.`);
  return child;
}

beforeEach(() => {
  vi.useFakeTimers();
  fixture.children = [];
  fixture.fork.mockReset().mockImplementation(() => {
    const child = new FakeChild();
    fixture.children.push(child);
    return child;
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("where this computer transcribes", () => {
  it("runs the voice helper where its library lists a graphics provider and keeps the window's recognizer elsewhere", () => {
    // What ONNX Runtime 1.24's builds list: Apple silicon's, an Intel Mac's
    // (no build) and Linux arm64's (no graphics provider).
    const graphicsCard = true;
    expect(recognizerPlaceFor({ providers: ["cpu", "webgpu", "coreml"], graphicsCard })).toBe(
      "helper",
    );
    expect(recognizerPlaceFor({ providers: null, graphicsCard })).toBe("window");
    expect(recognizerPlaceFor({ providers: ["cpu"], graphicsCard })).toBe("window");
  });
});

describe("the voice helper process", () => {
  const options = { entryPath: "/app/out/main/voiceHelper.js", modelsDir: "/data/models" };

  it("starts on the first recording with the models directory, and hands it the recording", async () => {
    const helper = createVoiceHelper(options);
    expect(fixture.fork).not.toHaveBeenCalled();
    const audio = new Float32Array([0.25, -0.25]);
    const words = helper.transcribe(audio);
    expect(fixture.fork).toHaveBeenCalledWith(options.entryPath, [options.modelsDir], {
      serviceName: "Infinitary Voice",
      stdio: "inherit",
      env: expect.any(Object),
    });
    const child = forked(0);
    expect(child.sent[0]).toMatchObject({ type: "transcribe", audio });
    child.reply(0, { type: "result", text: "Please fix the login page." });
    await expect(words).resolves.toBe("Please fix the login page.");
  });

  it("ends the process after three idle minutes and starts a fresh one for the next recording", async () => {
    const helper = createVoiceHelper(options);
    const warm = helper.warmUp();
    const child = forked(0);
    child.reply(0, { type: "ready" });
    await warm;
    vi.advanceTimersByTime(RECOGNIZER_IDLE_MS - 1);
    expect(child.ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.ended).toHaveBeenCalledOnce();
    const again = helper.warmUp();
    expect(fixture.fork).toHaveBeenCalledTimes(2);
    forked(1).reply(0, { type: "ready" });
    await again;
  });

  it("fails a recording whose helper exits, and starts another for the next", async () => {
    const helper = createVoiceHelper(options);
    const words = helper.transcribe(new Float32Array(8));
    forked(0).emit("exit", 9);
    await expect(words).rejects.toThrow("The voice helper stopped working.");
    const next = helper.transcribe(new Float32Array(8));
    const child = forked(1);
    child.reply(0, { type: "result", text: "again" });
    await expect(next).resolves.toBe("again");
  });

  it("ends the process when the app releases it", () => {
    const helper = createVoiceHelper(options);
    void helper.warmUp().catch(() => {});
    helper.release();
    expect(forked(0).ended).toHaveBeenCalledOnce();
  });

  // #1686: one voice pass that never ended - on Microsoft's software adapter it ran over 20
  // minutes - held every later request behind it, so each hold showed "transcribing what you
  // said" until the app quit. #1517 met the same wait. Past its limit the helper is ended, what
  // waited fails (the window then says it could not transcribe), and the next press answers.
  it("#1686: ends a helper whose warm-up never ends, fails what waited behind it, and answers the next press in a fresh helper", async () => {
    const log = vi.fn();
    const helper = createVoiceHelper({ ...options, log });
    const warm = helper.warmUp();
    const words = helper.transcribe(new Float32Array(8));
    const stuck = forked(0);
    expect(stuck.sent.map((request) => request.type)).toEqual(["init", "transcribe"]);
    vi.advanceTimersByTime(RECOGNIZER_LIMIT_MS - 1);
    expect(stuck.ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stuck.ended).toHaveBeenCalledOnce();
    await expect(warm).rejects.toThrow("The voice recognizer took longer than 240 s");
    await expect(words).rejects.toThrow("The voice recognizer took longer than 240 s");
    // The app ended it on purpose: no line says it exited by itself.
    expect(log).not.toHaveBeenCalled();

    const next = helper.transcribe(new Float32Array(8));
    const fresh = forked(1);
    fresh.reply(0, { type: "result", text: "Please fix the login page." });
    await expect(next).resolves.toBe("Please fix the login page.");
  });

  it("#1686: starts a waiting transcription's limit only once the warm-up ahead of it answered", async () => {
    const helper = createVoiceHelper(options);
    const warm = helper.warmUp();
    const words = helper.transcribe(new Float32Array(8));
    const child = forked(0);
    vi.advanceTimersByTime(RECOGNIZER_LIMIT_MS - 1);
    child.reply(0, { type: "ready" });
    await warm;
    vi.advanceTimersByTime(RECOGNIZER_LIMIT_MS - 1);
    expect(child.ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.ended).toHaveBeenCalledOnce();
    await expect(words).rejects.toThrow("The voice recognizer took longer than 240 s");
  });

  it("keeps the speech library's load failure and an unexpected exit in the voice log", () => {
    const log = vi.fn();
    const helper = createVoiceHelper({ ...options, log });
    void helper.warmUp().catch(() => {});
    const child = forked(0);
    child.emit("message", { type: "log", line: "The speech library did not load: boom" });
    child.emit("exit", 3);
    expect(log.mock.calls).toEqual([
      ["The speech library did not load: boom"],
      ["The voice helper exited with code 3."],
    ]);
  });
});

/** The environment the helper at `index` was started with. */
function startedEnv(index: number): NodeJS.ProcessEnv {
  const options = fixture.fork.mock.calls[index]?.[2] as { env: NodeJS.ProcessEnv } | undefined;
  if (!options) throw new Error(`No helper process ${index} was started.`);
  return options.env;
}

/** Lets the helper's promise chain run to its next wait. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

// #1503: on a computer with a 2 GB NVIDIA card beside Intel graphics, the
// speech library takes the discrete card, cannot fit the model there, and
// dictation failed every time while the Intel graphics could hold it.
describe("a graphics card too small for the model", () => {
  /** The reporter's own error on that card. */
  const OUT_OF_MEMORY =
    "WebGPU validation failed. [Invalid Buffer (unlabeled)] is invalid. - While encoding [CommandEncoder (unlabeled)].CopyBufferToBuffer([Buffer (unlabeled)], 0, [Invalid Buffer (unlabeled)], 0, 1536000). - While finishing [CommandEncoder (unlabeled)].";
  const HIDE_NVIDIA = { VK_LOADER_DRIVERS_DISABLE: "*nvidia*,*nouveau*" };

  function helperWith(otherCard: VoiceHelperOptions["otherCard"], log?: (line: string) => void) {
    return createVoiceHelper({
      entryPath: "/app/out/main/voiceHelper.js",
      modelsDir: "/data/models",
      otherCard,
      log,
    });
  }

  // The voice log keeps the move and the card's own error, which no answer to the window carries.
  it("keeps the move to the other card in the voice log, with the card's error", async () => {
    const log = vi.fn();
    const helper = helperWith(() => HIDE_NVIDIA, log);
    const warm = helper.warmUp();
    forked(0).reply(0, { type: "error", message: OUT_OF_MEMORY });
    await settle();
    expect(log.mock.calls).toEqual([
      [
        `The graphics card could not hold the speech model, so the voice helper moves to another card: ${OUT_OF_MEMORY}`,
      ],
    ]);
    forked(1).reply(0, { type: "ready" });
    await warm;
  });

  it("starts the helper again on the other card, runs the request there, and keeps that card for the run", async () => {
    const helper = helperWith(() => HIDE_NVIDIA);
    const warm = helper.warmUp();
    forked(0).reply(0, { type: "error", message: OUT_OF_MEMORY });
    await settle();
    expect(forked(0).ended).toHaveBeenCalledOnce();
    expect(startedEnv(1)).toMatchObject(HIDE_NVIDIA);
    expect(forked(1).sent[0]).toMatchObject({ type: "init" });
    forked(1).reply(0, { type: "ready" });
    await warm;

    vi.advanceTimersByTime(RECOGNIZER_IDLE_MS);
    expect(forked(1).ended).toHaveBeenCalledOnce();
    const words = helper.transcribe(new Float32Array(8));
    expect(startedEnv(2)).toMatchObject(HIDE_NVIDIA);
    forked(2).reply(0, { type: "result", text: "Polish words" });
    await expect(words).resolves.toBe("Polish words");
  });

  it("moves a recording that waited behind the failed warm-up to the other card", async () => {
    const helper = helperWith(() => HIDE_NVIDIA);
    const warm = helper.warmUp();
    const audio = new Float32Array([0.5, -0.5]);
    const words = helper.transcribe(audio);
    forked(0).reply(0, { type: "error", message: OUT_OF_MEMORY });
    await settle();
    const moved = forked(1);
    expect(moved.sent.map((each) => each.type).sort()).toEqual(["init", "transcribe"]);
    for (const [index, each] of moved.sent.entries()) {
      moved.reply(
        index,
        each.type === "init" ? { type: "ready" } : { type: "result", text: "on the Intel card" },
      );
    }
    await warm;
    await expect(words).resolves.toBe("on the Intel card");
    expect(moved.sent.find((each) => each.type === "transcribe")?.audio).toEqual(audio);
    expect(fixture.fork).toHaveBeenCalledTimes(2);
  });

  it("says the card has no memory for the model where there is no other card", async () => {
    const helper = helperWith(() => null);
    const words = helper.transcribe(new Float32Array(8));
    forked(0).reply(0, { type: "error", message: OUT_OF_MEMORY });
    const error = await words.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RecognizerError);
    expect((error as RecognizerError).failure).toBe("graphics-memory");
    expect(fixture.fork).toHaveBeenCalledOnce();
  });

  it("moves only once: the other card failing too says so", async () => {
    const helper = helperWith(() => HIDE_NVIDIA);
    const words = helper.transcribe(new Float32Array(8));
    forked(0).reply(0, { type: "error", message: OUT_OF_MEMORY });
    await settle();
    forked(1).reply(0, { type: "error", message: OUT_OF_MEMORY });
    const error = await words.catch((caught: unknown) => caught);
    expect((error as RecognizerError).failure).toBe("graphics-memory");
    expect(fixture.fork).toHaveBeenCalledTimes(2);
  });

  it("keeps the card for any other error", async () => {
    const helper = helperWith(() => HIDE_NVIDIA);
    const words = helper.transcribe(new Float32Array(8));
    forked(0).reply(0, { type: "error", message: "no adapter" });
    await expect(words).rejects.toThrow("no adapter");
    expect(fixture.fork).toHaveBeenCalledOnce();
  });
});

// #1686: Dictation off left a stuck helper using the processor until the app quit, whichever
// way it was turned off; the shell broadcasts every dictation change this way.
describe("the voice helper and Dictation off", () => {
  it("ends the helper when a broadcast turns Dictation off, and leaves it for Dictation on", () => {
    const release = vi.fn();
    const follow = endsOnDictationOff({ release });
    follow("inf:settings:dictation", { enabled: true, key: "ControlRight" });
    follow("inf:voice:progress", { fraction: 1 });
    expect(release).not.toHaveBeenCalled();
    follow("inf:settings:dictation", { enabled: false, key: "ControlRight" });
    expect(release).toHaveBeenCalledOnce();
  });
});

// The goal asks for the helper's load and inference errors in the voice log.
describe("the voice log of the helper's requests", () => {
  it("keeps a failed warm-up and a failed transcription with their errors, and fails them as before", async () => {
    const log = vi.fn();
    const logged = withFailuresLogged(
      {
        warmUp: () => Promise.reject(new Error("no adapter")),
        transcribe: () => Promise.reject(new Error("The voice helper stopped working.")),
      },
      log,
    );
    await expect(logged.warmUp()).rejects.toThrow("no adapter");
    await expect(logged.transcribe(new Float32Array(8))).rejects.toThrow(
      "The voice helper stopped working.",
    );
    expect(log.mock.calls).toEqual([
      ["The warm-up failed: no adapter"],
      ["The transcription failed: The voice helper stopped working."],
    ]);
  });
});
