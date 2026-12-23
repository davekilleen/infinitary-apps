import { createHash } from "node:crypto";
import type { ModelSession, SessionEvent } from "../../src/core/session/session.ts";

/** Keep the disposable first mate inside the source turn while the account runner calls its tools.
 * Without a read witness on that turn a native filing cannot keep the click or report as its origin. */
export function sourceSeat() {
  let listener: ((event: SessionEvent) => void) | undefined;
  let take: ((text: string) => void) | undefined;
  let release: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client: Pick<ModelSession, "prompt" | "subscribe"> = {
    subscribe: (onEvent) => {
      listener = onEvent;
      return () => {
        listener = undefined;
      };
    },
    prompt: async (text) => {
      if (!take) return;
      listener?.({
        type: "input_read",
        textSha256: createHash("sha256").update(text).digest("hex"),
      });
      take(text);
      take = undefined;
      await finished;
    },
  };
  return {
    client,
    receive: async (send: () => void) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<string>((resolve, reject) => {
          take = resolve;
          timeout = setTimeout(() => reject(Error("The source turn was not delivered")), 10000);
          send();
        });
      } finally {
        clearTimeout(timeout);
        take = undefined;
      }
    },
    end: () => release?.(),
  };
}
