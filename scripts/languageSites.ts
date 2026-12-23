import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { baseRef } from "./check-changed.ts";
import { additions, type Ledger, screenLedger, screenPlatforms, type ScreenGroups } from "./languageDebt.ts";

const path = "scripts/languageSites.json";
const sites: { turns: Ledger; fills: Ledger; screens: ScreenGroups } = JSON.parse(
  readFileSync(path, "utf8"),
);

export const { turns, fills } = sites;

/** A new branch must not restore an old exception, even if it removes another. */
export function growthProblems() {
  const base = process.env.CHANGE_BASE || baseRef();
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  if (!git(["ls-tree", base, "--", path]).trim()) return [];
  const before: typeof sites = JSON.parse(git(["show", `${base}:${path}`]));
  return [
    ...additions(before.turns, turns),
    ...additions(before.fills, fills),
    // Compare each platform separately so widening an exception to every runner is growth.
    ...screenPlatforms.flatMap((platform) =>
      additions(screenLedger(before.screens, platform), screenLedger(sites.screens, platform)).map(
        (issue) => `${platform}: ${issue}`,
      ),
    ),
  ];
}
