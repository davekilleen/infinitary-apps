import type { LiveVoiceView } from "@shared/liveVoice";
import { contractChange, listsChange } from "./contractChanges";
import { LIVE_VOICE_VIEWS } from "./liveVoiceSourcesCompatibility";

/**
 * The model a pick's test call tried, beside its check
 * (`live-voice-check-tried.md`). A view from before the change reads the
 * Live voice list strictly, so a field it does not know would leave the whole
 * list unreadable there.
 */
export const LIVE_VOICE_CHECK_TRIED_CHANGE = contractChange("live-voice-check-tried");

/** An answer as a view without the change reads it: the Live voice list without `tried`. */
export function liveVoiceTriedFor(
  channel: string,
  value: unknown,
  changes: readonly string[] | null | undefined,
): unknown {
  if (
    !LIVE_VOICE_VIEWS.has(channel) ||
    listsChange(changes, LIVE_VOICE_CHECK_TRIED_CHANGE) ||
    !value ||
    typeof value !== "object" ||
    !("tried" in value)
  )
    return value;
  const { tried: _tried, ...view } = value as LiveVoiceView;
  return view;
}
