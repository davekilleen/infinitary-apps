import { describe, expect, it } from "vitest";
import { pickFrom, seededRandom } from "../../../tests/helpers/seededRandom";
import { fetchFailure } from "./fetchFailure";

// Intent: INF-14571 asks that the cause kept from a failed fetch, which the folder notice and its
// repair task read, hold no token and no sign-in from a remote address. The rule, for every line
// git writes about a failed fetch:
//   The cause the app keeps never holds the user name or password of an address git names,
//   and still names that address's host.
// Each case is one of git's own fetch failure lines naming a generated address, with a sign-in
// of generated characters, failed the way `runGitProcess` fails it, given to the real
// `fetchFailure`.

const SEED = 0x14571;
const CASES = 2_000;

const HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "git.corp.example"];
const USERS = ["x-access-token", "oauth2", "git", "deploy", "kun.chen", "me@corp.example"];
/** What a password may hold where git echoes it as given: marks a URL treats as its own included. */
const PASSWORD_CHARACTERS =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.~%!$&'()*+,;=:@/?#[]";

/** Git's lines for a fetch that reached nothing (`http.c`, `transport.c`, `connect.c`). */
const URL_LINES = [
  (url: string) => `fatal: unable to access '${url}/': The requested URL returned error: 403`,
  (url: string) => `fatal: repository '${url}/' not found`,
  (url: string) => `fatal: Authentication failed for '${url}/'`,
  (url: string) => `fatal: '${url}' does not appear to be a git repository`,
  (url: string) => `error: unable to read askpass response from '${url}'`,
];

function generated(next: () => number, characters: string, shortest: number): string {
  const length = shortest + Math.floor(next() * 24);
  return Array.from({ length }, () => pickFrom(next, [...characters])).join("");
}

/** A failure shaped as `runGitProcess` rejects with it. */
function failed(stderr: string) {
  return Object.assign(
    new Error(`Command failed: git -C /work/shop fetch --quiet origin\n${stderr}`),
    { code: 128, killed: false, signal: null, stdout: "", stderr },
  );
}

describe("the cause kept from a failed fetch", () => {
  it(`never holds an address's sign-in and keeps its host, in ${CASES} generated lines`, () => {
    const next = seededRandom(SEED);
    for (let at = 0; at < CASES; at++) {
      const host = pickFrom(next, HOSTS);
      const user =
        next() < 0.5 ? pickFrom(next, USERS) : generated(next, "abcdefghijklmnopqrstuvwxyz", 6);
      const password = generated(next, PASSWORD_CHARACTERS, 8);
      const path = `${generated(next, "abcdefghijklmnopqrstuvwxyz-", 3)}/shop.git`;
      const form = Math.floor(next() * 4);
      const line =
        form === 0
          ? pickFrom(next, URL_LINES)(`https://${user}:${password}@${host}/${path}`)
          : form === 1
            ? pickFrom(next, URL_LINES)(`https://${password}@${host}/${path}`)
            : form === 2
              ? pickFrom(next, URL_LINES)(`ssh://${user}@${host}:2222/${path}`)
              : `${user}@${host}: Permission denied (publickey).`;
      const trailer = next() < 0.5 ? "" : "\nPlease make sure you have the correct access rights";
      const kept = fetchFailure(failed(`${line}${trailer}\n`));
      const said = kept.said ?? "";
      const where = `case ${at}: ${line}`;
      expect(kept.kind, where).toBe("transport");
      expect(said, where).toContain(host);
      if (form !== 1) expect(said, where).not.toContain(`${user}@`);
      if (form <= 1) expect(said, where).not.toContain(password);
    }
  });

  it("keeps a Git 2.51 ref-lock collision distinct from a transport failure", () => {
    const locked =
      "error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/work/my shop/.git/refs/remotes/origin/main.lock': File exists.";
    expect(fetchFailure({ ...failed(`${locked}\n`), code: 255 })).toEqual({
      kind: "ref-update",
      said: locked,
    });
    const unusual = locked.replaceAll("main", "with\u00a0space").replace("my shop", "my\nshop");
    expect(fetchFailure({ ...failed(`${unusual}\n`), code: 255 }).kind).toBe("ref-update");
    expect(fetchFailure({ ...failed(`remote: ${unusual}\n`), code: 255 }).kind).toBe("other");
    const unrelatedPath = unusual.replace("/with\u00a0space.lock", "/other.lock");
    expect(fetchFailure({ ...failed(`${unrelatedPath}\n`), code: 255 }).kind).toBe("other");
    expect(
      fetchFailure({ ...failed("ssh: connect to host example.invalid failed\n"), code: 255 }).kind,
    ).toBe("other");
  });

  it("keeps the kind alone when git said nothing before the time limit stopped it", () => {
    const stopped = Object.assign(new Error("Command failed: git -C /work/shop fetch\n"), {
      code: null,
      killed: true,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
    });
    expect(fetchFailure(stopped)).toEqual({ kind: "timeout" });
  });
});
