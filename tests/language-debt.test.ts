import { expect, it } from "vitest";
import { additions, languageDebt, screenLedger, screenPlatforms } from "../scripts/languageDebt";

// The language sweep's old findings can only shrink. Replacing one blank with another is growth too.
it("accounts for each occurrence of two catalog blanks independently", () => {
  const sites = (count: number, records: number) => [
    ...Array<string>(count).fill("settingsUsageRecordsOf count: String(reported)"),
    ...Array<string>(records).fill("settingsUsageRecordsOf records: String(amount.records)"),
  ];
  for (let a = 0; a <= 3; a++)
    for (let b = 0; b <= 3; b++)
      for (let c = 0; c <= 3; c++)
        for (let d = 0; d <= 3; d++) {
          const base = { settings: sites(a, b) };
          const now = { settings: sites(c, d) };
          expect(additions(base, now)).toHaveLength(Math.max(0, c - a) + Math.max(0, d - b));
          const check = languageDebt(base);
          for (const site of now.settings) check.report(site, 420, "format the blank");
          expect(check.finish()).toHaveLength(Math.abs(c - a) + Math.abs(d - b));
        }
});

// The sweep measured different line widths on Linux and Mac. A finding belongs only to the platform that showed it.
it("keeps each screen allowance on its measured platforms", () => {
  const on = ["en-XA home/first-launch"];
  const issues = ["fm-gate-choice-line horizontal overflow"];
  for (const platform of [...screenPlatforms, undefined]) {
    const groups = { "app/stage": [{ platform, on, issues }] };
    for (const runner of screenPlatforms) {
      const expected = platform === undefined || runner === platform ? 1 : 0;
      expect(screenLedger(groups, runner)["app/stage"]).toHaveLength(expected);
    }
  }
});
