import { expect, it } from "vitest";
import { homeOnlyDoors, problems } from "../scripts/home-only";
import { LEDGER } from "../scripts/home-only-ledger";
import { ONLY_IN_ITS_OWN_WINDOW } from "../src/core/secrets/fromAWindow";
import { CORE_INVOKE_CHANNELS, invokeContract } from "../src/shared/ipc";

// docs/principles.md, 2026-12-20: every home-only door needs its own accounting.
it("matches the registered core requests and Secrets actions and refuses each unexplained or stale count", () => {
  const doors = homeOnlyDoors();
  const keys = [...doors.keys()];
  expect(keys.filter((key) => key.startsWith("inf:")).sort()).toEqual(
    CORE_INVOKE_CHANNELS.filter((key) => invokeContract[key].reach === "home").sort(),
  );
  expect(keys.filter((key) => key.startsWith("secret:")).sort()).toEqual(
    [...ONLY_IN_ITS_OWN_WINDOW].map((action) => `secret:${action}`).sort(),
  );
  expect(problems(doors, LEDGER)).toEqual([]);
  for (const [key, entries] of Object.entries(LEDGER)) {
    const removed = new Map(doors);
    removed.delete(key);
    const missing = { ...LEDGER };
    delete missing[key];
    const extra = entries.map((entry) => ({ ...entry, count: entry.count + 1 }));
    for (const errors of [
      problems(removed, LEDGER),
      problems(doors, missing),
      problems(doors, { ...LEDGER, [key]: extra }),
      problems(doors, {
        ...LEDGER,
        [key]: entries.map(({ count }) => ({ kind: "owns", count, why: " " })),
      }),
    ])
      expect(errors, key).toEqual([expect.stringContaining(`${key}:`)]);
  }
});
