export type Ledger = Record<string, readonly string[]>;

/** One entry covers one occurrence. Distinct blanks in a message and repeated calls count separately. */
export function languageDebt(entries: Ledger) {
  const remaining = Object.entries(entries).flatMap(([owner, sites]) =>
    sites.map((site) => ({ owner, site })),
  );
  const problems: string[] = [];
  return {
    report(site: string, line: number, fix: string) {
      const index = remaining.findIndex((entry) => entry.site === site);
      if (index < 0) problems.push(`${site} (line ${line}): ${fix}`);
      else remaining.splice(index, 1);
    },
    finish() {
      for (const { owner, site } of remaining)
        problems.push(`${site}: remove the unused language debt entry (${owner})`);
      return problems;
    },
  };
}

export function additions(base: Ledger, now: Ledger) {
  const problems: string[] = [];
  for (const [owner, sites] of Object.entries(now)) {
    if (!owner.trim()) problems.push("Language findings need an owner");
    const allowed = [...(base[owner] ?? [])];
    for (const site of sites) {
      const index = allowed.indexOf(site);
      if (index < 0)
        problems.push(`${owner}: ${site} is new; fix it rather than growing the language ledger`);
      else allowed.splice(index, 1);
    }
  }
  return problems;
}

export const screenPlatforms = ["mac", "linux", "windows"] as const;
export type ScreenPlatform = (typeof screenPlatforms)[number];
export type ScreenGroups = Record<
  string,
  { platform?: ScreenPlatform; on: string[]; issues: string[] }[]
>;

/** Identical layouts share the listing, not their allowance: a fix on one screen cannot pay for a fault on another. */
export function screenLedger(
  groups: ScreenGroups,
  platform: ScreenPlatform,
  visited?: ReadonlySet<string>,
): Ledger {
  return Object.fromEntries(
    Object.entries(groups).map(([owner, entries]) => [
      owner,
      entries
        .filter((entry) => !entry.platform || entry.platform === platform)
        .flatMap(({ on, issues }) =>
          on.filter((screen) => !visited || visited.has(screen))
            .flatMap((screen) => issues.map((issue) => `${screen}: ${issue}`)),
        ),
    ]),
  );
}
