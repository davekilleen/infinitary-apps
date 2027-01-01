import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { hostPlatform } from "../platform";
import { giveProgramsOnlyTheirDescriptors } from "../programDescriptors";
import { failureOf, type GitHelperChildMessage, type GitHelperParentMessage } from "./gitHelper";
import { runGitDirectly } from "./gitProcess";

/**
 * The git helper's entry (`GitHelper`): it starts each git it is asked for and
 * answers with its output or its failure.
 *
 * The same file runs under Electron's `utilityProcess` in the app (reached
 * through `HostCapabilities.gitHelperProcess`) and under a plain `fork` in
 * tests, so it speaks to whichever parent port it was given.
 */

type Port = {
  send: (message: GitHelperChildMessage) => void;
  listen: (listener: (message: GitHelperParentMessage) => void) => void;
};

function parentPort(): Port {
  const electronPort = (
    process as unknown as {
      parentPort?: {
        postMessage: (message: unknown) => void;
        on: (event: "message", listener: (event: { data: unknown }) => void) => void;
      };
    }
  ).parentPort;
  if (electronPort) {
    return {
      send: (message) => electronPort.postMessage(message),
      listen: (listener) =>
        electronPort.on("message", (event) => listener(event.data as GitHelperParentMessage)),
    };
  }
  if (process.send) {
    const send = process.send.bind(process);
    return {
      send: (message) => {
        send(message);
      },
      listen: (listener) =>
        process.on("message", (message) => listener(message as GitHelperParentMessage)),
    };
  }
  throw new Error("the git helper has no parent to answer");
}

// A Ctrl-C or a closed terminal signals every process of the app's group. The
// app then quits in its own time, still running git, and a git in a group of
// its own is to outlive the signal; both need this process to.
process.on("SIGINT", () => {});
process.on("SIGHUP", () => {});

// This process is Chromium's too in the app, so its gits need the rule the app's own starts have.
giveProgramsOnlyTheirDescriptors();

const port = parentPort();
const aborts = new Map<number, AbortController>();
const permits = new Map<number, () => void>();
const gate = process.argv[2];

/** Says this helper is ready, which on Linux it is only with a gate it can run. */
async function begin(): Promise<void> {
  if (hostPlatform() === "linux") {
    if (!gate) throw new Error("the git start gate is missing");
    await access(gate, constants.X_OK);
  }
  port.send({ type: "ready" });
}

port.listen((message) => {
  if (message.type === "registered") {
    permits.get(message.id)?.();
    permits.delete(message.id);
    return;
  }
  if (message.type === "abort") {
    aborts.get(message.id)?.abort();
    return;
  }
  const { id, file, args, run } = message;
  const controller = new AbortController();
  if (message.abortable) aborts.set(id, controller);
  const announce = (pid: number, ownGroup: boolean) =>
    port.send({ type: "started", id, pid, ownGroup });
  runGitDirectly(file, args, {
    ...run,
    ...(message.abortable ? { signal: controller.signal } : {}),
    ...(gate
      ? {
          launchGate: {
            file: gate,
            register: (pid, ownGroup, permit) => {
              permits.set(id, permit);
              announce(pid, ownGroup);
            },
          },
        }
      : { onStart: announce }),
  })
    .then(
      (stdout) => port.send({ type: "ended", id, stdout }),
      (error: Error) => port.send({ type: "failed", id, failure: failureOf(error) }),
    )
    .finally(() => {
      aborts.delete(id);
      permits.delete(id);
    });
});

begin().catch((error) => {
  console.error(error);
  process.exit(1);
});
