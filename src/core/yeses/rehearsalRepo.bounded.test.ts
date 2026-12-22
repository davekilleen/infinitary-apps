import { expect, it } from "vitest";
import { rehearsalRoute } from "./rehearsalRepo";

// The approved project-setting choice: only a configured destination, from its source
// repository through the source's GitHub.com route, qualifies for rehearsal approval reuse.
it("matches only the source setting and the exact cross-repository GitHub.com destination", () => {
  const github = { kind: "github", host: "github.com" };
  const enterprise = { kind: "github", host: "git.corp.example" };
  const local = { kind: "none", host: null };
  const destination = "meter-team/check-rehearsal";
  const unrelated = "meter-team/release";
  const paths = [
    ["/repos/Meter-Team/Check-Rehearsal/issues/42/comments", destination],
    ["/repos/meter-team/release/issues/42/comments", unrelated],
    ["/organizations/meter-team/settings", undefined],
  ] as const;
  for (const source of [github, enterprise, local]) {
    for (const sender of [github, enterprise, local]) {
      for (const configured of [undefined, destination, unrelated]) {
        for (const own of [true, false]) {
          for (const [path, repository] of paths) {
            const expected =
              source === github && sender === github && !own && configured === repository
                ? repository
                : undefined;
            expect(rehearsalRoute(source, sender, configured, { own, path })).toBe(expected);
          }
        }
      }
    }
  }
});
