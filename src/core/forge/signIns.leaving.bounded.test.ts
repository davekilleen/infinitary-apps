import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { integrationKeys } from "../../../tests/helpers/integrationKeys";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  type ForgeRenewal,
  type ForgeSignInProvider,
  type ForgeSignInRecord,
  ForgeSignInStore,
  ForgeSignIns,
} from "./signIns";
import {
  type ForgeSignInValues,
  type KeptSignIn,
  sealedSignInValues,
  secretsSignInValues,
} from "./signInValues";

/**
 * Formal verification, bounded check. The rule, from INF-15617's goal and
 * docs/forge.md ("Where a sign-in is kept"): the seal a home makes of a
 * sign-in Secrets keep before its first mate moves away never loses the
 * sign-in or leaves it in two entries - a pass that finishes leaves a seal
 * this computer's work half opens and no Secrets entry, and a pass cut off
 * at any step, which stops the move and starts the first mate here again,
 * leaves a sign-in that works with exactly one entry, which its file names.
 * Every case: a renewing and a key sign-in, cut at every step the pass
 * takes (each custody call before it starts or after it lands, each write
 * of the file or of what is left to forget before it lands), the cut ending
 * every step after it as a crash would, then started again here either
 * moved at once or first asked for its token.
 */

const HOST = "github.com";
const START = Date.parse("2026-12-01T09:00:00.000Z");

/** The steps of one host's seal, through the file's last write. */
const SEAL_STEPS = 8;

type Step = { kind: string; at: "before" | "after" };

class Interrupted extends Error {}

function github(renewing: boolean) {
  const live = new Set(["gho_from_file"]);
  let liveRefresh = "ghr_1";
  let renewals = 0;
  const provider: ForgeSignInProvider = {
    host: HOST,
    name: "GitHub",
    start: async () => {
      throw new Error("no device flow here");
    },
    wait: async () => ({ outcome: "denied" }),
    whoAmI: async (token) =>
      live.has(token)
        ? { state: "ok", login: "octo", status: 200 }
        : { state: "rejected", status: 401 },
    ...(renewing
      ? {
          renew: async (refreshToken: string): Promise<ForgeRenewal> => {
            if (refreshToken !== liveRefresh)
              return { outcome: "refused", reason: "bad_refresh_token" };
            renewals += 1;
            live.clear();
            live.add(`gho_renewed_${renewals}`);
            liveRefresh = `ghr_${renewals + 1}`;
            return {
              outcome: "renewed",
              token: `gho_renewed_${renewals}`,
              scopes: ["repo"],
              refreshToken: liveRefresh,
              expiresInS: 8 * 3600,
            };
          },
        }
      : {}),
  };
  return { provider, live: (token: string) => live.has(token) };
}

/** The store, with every write of a sign-in's file, or of what is left to forget, a step that may be cut off before it lands. */
class CutStore extends ForgeSignInStore {
  step: (kind: string) => void = () => {};
  override write(host: string, record: ForgeSignInRecord): void {
    this.step("write");
    super.write(host, record);
  }
  override setForgetting(entries: readonly KeptSignIn[]): void {
    this.step("forgetting");
    super.setForgetting(entries);
  }
}

/** The values, with each read, keep and forget a step cut off before it starts or after it lands. */
function cutValues(
  values: ForgeSignInValues,
  step: (kind: string, at: Step["at"]) => void,
): ForgeSignInValues {
  return {
    ...values,
    keep: async (value, label, into) => {
      step("keep", "before");
      const kept = await values.keep(value, label, into);
      step("keep", "after");
      return kept;
    },
    use: async (input) => {
      step("read", "before");
      const used = await values.use(input);
      step("read", "after");
      return used;
    },
    forget: async (kept) => {
      step("forget", "before");
      const gone = await values.forget(kept);
      step("forget", "after");
      return gone;
    },
  };
}

function everyFile(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? everyFile(path) : [path];
  });
}

type Case = { renewing: boolean; tokenFirst: boolean };

/** One case: a sign-in the home keeps in Secrets, sealed for leaving with the `cut`-th step cut off. */
async function sealCutAt({ renewing, tokenFirst }: Case, cut: number | undefined) {
  const host = github(renewing);
  const root = join(scratchDir("infinitary-forges-leaving-"), "forges");
  mkdirSync(join(root, HOST), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(root, HOST, "sign-in.json"),
    `${JSON.stringify({
      token: "gho_from_file",
      ...(renewing ? { refreshToken: "ghr_1", expiresAt: START + 8 * 3600_000 } : {}),
      scopes: ["repo"],
      login: "octo",
      createdAt: START - 1000,
    })}\n`,
    { mode: 0o600 },
  );
  const secrets = integrationKeys();
  const lock = disposableCustody();
  const store = new CutStore(root);
  const service = (values?: ForgeSignInValues, on: ForgeSignInStore = store) => {
    const signIns = new ForgeSignIns({
      store: on,
      providers: [host.provider],
      projectsOn: () => 1,
      push: () => {},
      now: () => START,
    });
    if (values) signIns.keepValuesIn(values);
    return signIns;
  };
  const steps: Step[] = [];
  // A cut is a crash: the step it lands on and every step after it never run.
  const take = (kind: string, at: Step["at"]) => {
    steps.push({ kind, at });
    if (cut !== undefined && steps.length >= cut) throw new Interrupted(`cut at ${kind} ${at}`);
  };
  // The home keeps it in Secrets, as this version moved it there.
  const home = service(secretsSignInValues(secrets.keys, sealedSignInValues(lock)));
  await home.move();
  const keptRef = JSON.parse(readFileSync(join(root, HOST, "sign-in.json"), "utf8")).secret;
  const leaving = service(
    cutValues(secretsSignInValues(secrets.restart(), sealedSignInValues(lock)), take),
  );
  store.step = (kind) => take(kind, "before");
  await leaving.sealForLeaving(cutValues(sealedSignInValues(lock), take));
  store.step = () => {};
  const read = () => {
    const file = JSON.parse(readFileSync(join(root, HOST, "sign-in.json"), "utf8"));
    const disk = everyFile(root)
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    return { file, disk };
  };
  const entries = async () =>
    (await secrets.entries()).filter((entry) => !entry.discoverable).map((entry) => entry.ref);
  if (cut === undefined) {
    // The move went on: the record carries Secrets as they stand, and the work half starts.
    const carried = await entries();
    const left = read();
    const work = service(sealedSignInValues(lock), new ForgeSignInStore(root));
    if (tokenFirst) await work.checkHealth();
    return { steps, keptRef, carried, ...left, token: await work.token(HOST), host };
  }
  // Cut off: the move stops and the first mate starts here again.
  const again = service(
    secretsSignInValues(secrets.restart(), sealedSignInValues(lock)),
    new ForgeSignInStore(root),
  );
  if (tokenFirst) await again.token(HOST);
  await again.move();
  const after = read();
  return {
    steps,
    keptRef,
    carried: await entries(),
    ...after,
    token: await again.token(HOST),
    host,
  };
}

describe("a seal before a move away never loses the sign-in or leaves it in two entries", () => {
  const cases: Case[] = [false, true].flatMap((renewing) =>
    [false, true].map((tokenFirst) => ({ renewing, tokenFirst })),
  );
  for (const one of cases) {
    const kind = one.renewing ? "renewing sign-in" : "key";
    const asked = one.tokenFirst ? ", its token asked first at the next start" : "";
    it(`holds for a ${kind} whole and at every cut${asked}`, async () => {
      const whole = await sealCutAt(one, undefined);
      expect(whole.steps.map((step) => `${step.kind} ${step.at}`)).toEqual([
        "read before",
        "read after",
        "keep before",
        "keep after",
        "write before",
        "forget before",
        "forget after",
        "write before",
      ]);
      expect(whole.carried).toEqual([]);
      expect(whole.file).not.toHaveProperty("secret");
      expect(whole.file.sealed).toEqual(expect.any(String));
      expect(whole.disk).not.toMatch(/gho_|ghr_/);
      expect(whole.token && whole.host.live(whole.token)).toBe(true);
      for (let cut = 1; cut <= SEAL_STEPS; cut += 1) {
        const at = await sealCutAt(one, cut);
        const where = `cut at step ${cut} (${at.steps[cut - 1]?.kind} ${at.steps[cut - 1]?.at})`;
        expect(at.carried, where).toEqual([at.file.secret]);
        expect(at.file, where).not.toHaveProperty("token");
        expect(at.file, where).not.toHaveProperty("sealed");
        expect(at.disk, where).not.toMatch(/gho_|ghr_/);
        expect(at.token && at.host.live(at.token), where).toBe(true);
      }
    });
  }
});
