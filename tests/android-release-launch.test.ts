import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cardInMiddle,
  type LaunchReading,
  launchFindings,
} from "../scripts/android-release-launch.ts";

// Readings and windows the release launch check took on an emulator (tests/fixtures/android-release-launch/README.md).
const FIXTURES = join(import.meta.dirname, "fixtures/android-release-launch");
const reading = (name: string): LaunchReading =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}-reading.json`), "utf8"));
const window = (name: string) => readFileSync(join(FIXTURES, `${name}.xml`), "utf8");

// The ask: the Android release bundle starts and stays running on a device, and a check launches that bundle before
// any Play upload. Build 15 reached Play's testers and stopped at once on every device; the release review then asked
// that the check walk the sample, Home, a card and Tasks and hold that the process lives and the crash buffer is empty
// (docs/android-build.md, "The release launch check").
describe("the release launch check's findings", () => {
  it("finds nothing in the fixed bundle's walk through the sample", () => {
    expect(launchFindings(reading("fixed"))).toEqual([]);
  });

  it("finds build 15's crash at start when WorkManager's database has no constructor", () => {
    const findings = launchFindings(reading("no-keep-rules"));
    expect(findings).toHaveLength(4);
    expect(findings[0]).toBe("The app's process was not running once its start returned.");
    expect(findings[1]).toBe(
      "The first screen's Look around a sample did not show within 30 seconds.",
    );
    expect(findings[2]).toMatch(
      /^The crash buffer is not empty:\n12-20 09:08:46\.245 {2}3030 {2}3030 E AndroidRuntime: FATAL EXCEPTION: main\n/,
    );
    expect(findings[2]).toContain(
      "Caused by: java.lang.RuntimeException: Failed to create an instance of androidx.work.impl.WorkDatabase",
    );
    expect(findings[3]).toBe("WorkManager gave no result for its diagnostics work.");
  });

  // Every screen draws with only Room's rule kept, so only the one-time work, the kind the widget runs, shows the fault.
  it("finds the one-time work that fails to make its input merger, though every screen showed", () => {
    expect(launchFindings(reading("room-rule-only"))).toEqual([
      [
        "WorkManager gave no result for its diagnostics work:",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: Trouble instantiating + androidx.work.OverwritingInputMerger",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: java.lang.InstantiationException: java.lang.Class<androidx.work.OverwritingInputMerger> has no zero argument constructor",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat java.lang.Class.newInstance(Native Method)",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat l37.run(r8-map-id-ae3a3bbf651cc3b88e77753ef34210f6d139badc792d506d349679b7883eb98b:291)",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat cy1.run(r8-map-id-ae3a3bbf651cc3b88e77753ef34210f6d139badc792d506d349679b7883eb98b:627)",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat java.util.concurrent.ThreadPoolExecutor.runWorker(ThreadPoolExecutor.java:1156)",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat java.util.concurrent.ThreadPoolExecutor$Worker.run(ThreadPoolExecutor.java:651)",
        "12-20 09:09:32.146  2917  2948 E WM-InputMerger: \tat java.lang.Thread.run(Thread.java:1119)",
        "12-20 09:09:32.146  2917  2948 E WM-WorkerWrapper: Could not create Input Merger androidx.work.OverwritingInputMerger",
      ].join("\n"),
    ]);
  });
});

// The walk presses the card pager's next chevron and waits for another card in the middle; the row shows a strip of
// each neighbouring card at its edges, which must not count as the card shown.
describe("the card in the middle of Home", () => {
  it("is the first sample card, with the next one's strip at the right edge", () => {
    expect(cardInMiddle(window("home"))).toBe("photo");
  });

  it("is the second sample card once the pager moved, with both neighbours' strips at the edges", () => {
    expect(cardInMiddle(window("next-card"))).toBe("friday");
  });
});
