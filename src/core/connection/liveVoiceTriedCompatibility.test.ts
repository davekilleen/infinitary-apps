import { type LiveVoiceView, liveVoiceViewSchema } from "@shared/liveVoice";
import { expect, it } from "vitest";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

// The model a pick's test call tried (`live-voice-check-tried.md`): a view
// from before the change reads the Live voice list strictly, so it gets the
// list without `tried` and still sees the check, while a current view gets
// the model the line names.

/** The list as a view from before the change reads it: the same shape, strict, without `tried`. */
const olderView = liveVoiceViewSchema.omit({ tried: true });

const earlier = { source: "gemini", model: "gemini-3.8-live", name: "Gemini 3.8 Live" } as const;
const transcribe = {
  source: "gemini",
  model: "gemini-3.5-transcribe-live",
  name: "Gemini 3.5 Transcribe Live",
} as const;

const refused: LiveVoiceView = {
  pick: { source: earlier.source, model: earlier.model },
  state: "ready",
  models: [earlier, { ...transcribe, refused: true }],
  geminiKey: "kept",
  approvals: { gemini: 1 },
  approvalVersion: 1,
  check: { outcome: "refused" },
  tried: { source: transcribe.source, model: transcribe.model },
};

it("leaves the tried model out for an older view, which still reads the check, and gives a current view the whole list", async () => {
  const at = await home({ dispatch: (async () => refused) as CoreDispatch });
  const grant = await at.join();
  const older = await connectClient(grant, { changes: ["live-voice-sources"] });
  const current = await connectClient(grant, {
    changes: ["live-voice-sources", "live-voice-check-tried"],
  });
  try {
    const asks = [
      ["inf:settings:live-voice", []],
      ["inf:settings:live-voice:set", [{ pick: refused.tried }]],
      ["inf:live-voice:key:set", ["made-up-key"]],
      ["inf:live-voice:key:remove", []],
    ] as const;
    for (const [channel, args] of asks) {
      const read = await older.invoke(channel, [...args] as never);
      expect(read).not.toHaveProperty("tried");
      expect(olderView.parse(read).check).toEqual({ outcome: "refused" });
      expect(liveVoiceViewSchema.parse(await current.invoke(channel, [...args] as never))).toEqual(
        refused,
      );
    }
  } finally {
    await older.close();
    await current.close();
  }
});
