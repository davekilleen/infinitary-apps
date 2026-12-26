import type { DictationSettings } from "@shared/dictation";
import {
  RecognizerClient,
  RecognizerError,
  type RecognizerLogLine,
  type RecognizerPlace,
  type RecognizerResponse,
  recognizerPlaceFor,
  type SpeechAbilityRequest,
  type SpeechAbilityResponse,
  type StartRecognizer,
} from "@shared/voiceRecognizer";
import { utilityProcess } from "electron";
import { hostEnv } from "../../core/hostEnv";
import { stopsWithoutWaiting } from "../host/stopWithoutWaiting";
import { graphicsCardReading } from "./graphicsCard";

/** The slice of a forked utility process the voice helper uses. */
export type VoiceHelperProcess = {
  postMessage: (message: unknown) => void;
  on: (
    event: "message",
    listener: (message: RecognizerResponse | SpeechAbilityResponse | RecognizerLogLine) => void,
  ) => void;
  once: (event: "exit", listener: (code: number) => void) => void;
  kill: () => boolean;
};

export type VoiceHelperOptions = {
  /** The built helper entry (out/main/voiceHelper.js, from ./voiceHelperEntry.ts). */
  entryPath: string;
  /** Where the downloaded model lives (userData/models). */
  modelsDir: string;
  /** Electron's `utilityProcess.fork` in the app; a stand-in in tests. */
  fork?: (entryPath: string, args: string[], env: NodeJS.ProcessEnv) => VoiceHelperProcess;
  /**
   * What the helper starts with to run on another card than the one its
   * speech library chose, or null where there is none (`otherCardEnv`,
   * ./graphicsCard.ts); asked once, when a card first cannot hold the model.
   */
  otherCard?: () => NodeJS.ProcessEnv | null;
  /** Keeps a line in the app's voice log (`AppPaths.voiceLogPath`). */
  log?: (line: string) => void;
};

const forkUtility = (
  entryPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): VoiceHelperProcess =>
  stopsWithoutWaiting(
    utilityProcess.fork(entryPath, args, {
      serviceName: "Infinitary Voice",
      stdio: "inherit",
      env,
    }),
  );

/**
 * Starts the voice helper process: Whisper in a process of its own, so the
 * model's graphics work and memory stay out of the window and out of the
 * process that draws every window frame. Recordings reach it in messages,
 * in memory only (D-13).
 */
export function voiceHelperStarter(
  options: VoiceHelperOptions,
  extraEnv: NodeJS.ProcessEnv = {},
): StartRecognizer {
  const fork = options.fork ?? forkUtility;
  const log = options.log ?? (() => {});
  return (events) => {
    const child = fork(options.entryPath, [options.modelsDir], hostEnv(extraEnv));
    let exited = false;
    let stopping = false;
    child.on("message", (message) => {
      if (message.type === "log") log(message.line);
      else if (message.type !== "ability") events.message(message);
    });
    child.once("exit", (code) => {
      exited = true;
      // i18n-exempt: a voice log line, never shown to a person
      if (!stopping) log(`The voice helper exited with code ${code}.`);
      events.failed(new Error("The voice helper stopped working."));
    });
    return {
      post: (request) => {
        if (exited) throw new Error("The voice helper stopped working.");
        child.postMessage(request);
      },
      stop: () => {
        stopping = true;
        if (!exited) child.kill();
      },
    };
  };
}

/**
 * The voice helper as the main process holds it: started on the first
 * recording, ended after three idle minutes, started again on the next.
 * When the card the speech library chose cannot hold the model and the
 * computer has another, the helper starts again on that one, the request
 * runs there, and every later one stays there for this run
 * (docs/architecture.md section 8, "A graphics card too small for the
 * model").
 */
export class VoiceHelper {
  private client: RecognizerClient;
  private onOtherCard = false;

  constructor(private readonly options: VoiceHelperOptions) {
    this.client = new RecognizerClient(voiceHelperStarter(options));
  }

  /** Loads the model and primes the graphics card once per helper. */
  warmUp(): Promise<void> {
    return this.run((client) => client.warmUp());
  }

  /** Transcribes 16 kHz mono PCM to text. */
  transcribe(audio: Float32Array): Promise<string> {
    return this.run((client) => client.transcribe(audio));
  }

  /** Ends the helper now; anything pending fails. */
  release(): void {
    this.client.release();
  }

  private async run<T>(call: (client: RecognizerClient) => Promise<T>): Promise<T> {
    const client = this.client;
    try {
      return await call(client);
    } catch (error) {
      // Another request moved the helper while this one waited on the old
      // card, whose stop failed it: it runs on the new one.
      if (client !== this.client) return this.run(call);
      const failure = error instanceof RecognizerError ? error.failure : null;
      if (failure !== "graphics-memory" || this.onOtherCard) throw error;
      const env = this.options.otherCard?.() ?? null;
      if (!env) throw error;
      // Moving once is the bound: the other card is the last there is.
      this.onOtherCard = true;
      this.options.log?.(
        // i18n-exempt: a voice log line, never shown to a person
        `The graphics card could not hold the speech model, so the voice helper moves to another card: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.client = new RecognizerClient(voiceHelperStarter(this.options, env));
      client.release(new Error("The voice helper moved to another graphics card."));
      return this.run(call);
    }
  }
}

/**
 * What the shell's broadcast of every dictation change does to the voice
 * helper: Dictation off ends it, however it was turned off - this window,
 * the first mate, a panel or another computer - so a pass still running
 * stops using the graphics card or processor (#1686); the next press with
 * Dictation on starts a fresh one.
 */
export function endsOnDictationOff(
  helper: Pick<VoiceHelper, "release">,
): (channel: string, payload: unknown) => void {
  return (channel, payload) => {
    if (channel === "inf:settings:dictation" && !(payload as DictationSettings).enabled)
      helper.release();
  };
}

/**
 * The helper's requests with each failure kept in the voice log, where its
 * error is still whole; the window only says it could not transcribe.
 */
export function withFailuresLogged(
  helper: Pick<VoiceHelper, "warmUp" | "transcribe">,
  log: (line: string) => void,
): Pick<VoiceHelper, "warmUp" | "transcribe"> {
  const logged = (request: string) => (error: unknown) => {
    // i18n-exempt: a voice log line, never shown to a person
    log(`The ${request} failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  };
  return {
    warmUp: () => helper.warmUp().catch(logged("warm-up")),
    transcribe: (audio) => helper.transcribe(audio).catch(logged("transcription")),
  };
}

export function createVoiceHelper(options: VoiceHelperOptions): VoiceHelper {
  return new VoiceHelper(options);
}

/** How long the helper has to say what its library can do before the window's recognizer stands in. */
export const SPEECH_ABILITY_TIMEOUT_MS = 10_000;

/**
 * Asks the voice helper what its speech library can do on this computer
 * (`SpeechAbilityRequest`): a helper started for this one question and ended
 * once it answers, which loads the library and opens no graphics device.
 * Resolves the providers the library lists, or null where it has no build
 * here, the helper stopped, or it did not answer in time.
 */
export function askSpeechAbility(
  options: VoiceHelperOptions,
  timeoutMs = SPEECH_ABILITY_TIMEOUT_MS,
): Promise<string[] | null> {
  const fork = options.fork ?? forkUtility;
  return new Promise((resolve) => {
    let child: VoiceHelperProcess | null = null;
    let settled = false;
    const settle = (providers: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.kill();
      resolve(providers);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    try {
      child = fork(options.entryPath, [options.modelsDir], hostEnv());
    } catch {
      settle(null);
      return;
    }
    const question: SpeechAbilityRequest = { id: 0, type: "ability" };
    child.on("message", (message) => {
      if (message.type === "log") options.log?.(message.line);
      else if (message.type === "ability" && message.id === question.id) settle(message.providers);
    });
    child.once("exit", () => settle(null));
    child.postMessage(question);
  });
}

/**
 * Where this computer transcribes (docs/architecture.md section 8, "Where
 * speech runs"), from what it can do rather than which system it is
 * (`recognizerPlaceFor`): settled once per run, on the first ask. A computer
 * with no graphics card settles it without starting anything; otherwise the
 * voice helper says what its library lists. The voice log keeps the answer
 * and what it was read from.
 */
export function speechPlace(options: VoiceHelperOptions): () => Promise<RecognizerPlace> {
  let place: Promise<RecognizerPlace> | null = null;
  return () => {
    place ??= (async () => {
      const graphicsCard = await graphicsCardReading();
      const providers = graphicsCard.present ? await askSpeechAbility(options) : null;
      const where = recognizerPlaceFor({ providers, graphicsCard: graphicsCard.present });
      options.log?.(
        // i18n-exempt: a voice log line, never shown to a person
        `Speech runs in: ${where} (graphics card ${graphicsCard.present ? "present" : "absent"}: ${graphicsCard.seen}; speech library providers: ${graphicsCard.present ? (providers?.join(", ") ?? "none") : "not asked"}).`,
      );
      return where;
    })();
    return place;
  };
}
