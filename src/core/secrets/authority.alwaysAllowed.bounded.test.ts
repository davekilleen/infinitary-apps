import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProtectedAuthority, type Rule } from "./authority";
import { RootKeys, sha256 } from "./custody";

/**
 * Intent: part 1 of INF-15946's approved plan (secret-always-allowed), from
 * the captain's ask for "a setting that makes a secret never ask the user for
 * approval (always allow for any usage from within infinitary)". The rule,
 * checked over every case up to its bound on the real saved record:
 *
 * A use runs with no card only when every key it names is Always allowed or
 * covered by an earlier exact-run Allow, and no saved Never covers any of its
 * keys; an administrator's policy that turns the setting off leaves only the
 * exact-run decisions; the use is named as allowed by the setting only when
 * every key it names passes by the setting.
 *
 * Bound: every key state below (a Never on no run, this run or any run; an Ask
 * on no run, this run, any run or another run; an Allow on no run, this run or
 * another run; Always allowed or not), every use naming one key or an ordered
 * pair of keys in those states, with the policy on and off.
 */

const RUN = sha256("operation: /usr/bin/env node scripts/report-usage.mjs");
const OTHER = sha256("operation: /bin/sh scripts/deploy-staging.sh");

const NEVER = ["none", "this", "any"] as const;
const ASK = ["none", "this", "any", "other"] as const;
const ALLOW = ["none", "this", "other"] as const;

type State = {
  ref: string;
  never: (typeof NEVER)[number];
  ask: (typeof ASK)[number];
  allow: (typeof ALLOW)[number];
  always: boolean;
};

const STATES: State[] = NEVER.flatMap((never) =>
  ASK.flatMap((ask) =>
    ALLOW.flatMap((allow) =>
      [false, true].map((always) => ({
        ref: `key-${never}-${ask}-${allow}-${always ? "always" : "asks"}`,
        never,
        ask,
        allow,
        always,
      })),
    ),
  ),
);

function rulesOf(state: State): Rule[] {
  const on = (where: "this" | "any" | "other") =>
    where === "this" ? { operation: RUN } : where === "other" ? { operation: OTHER } : {};
  return [
    ...(state.never === "none"
      ? []
      : [
          {
            id: `never-${state.ref}`,
            effect: "never" as const,
            secret: state.ref,
            ...on(state.never),
          },
        ]),
    ...(state.ask === "none"
      ? []
      : [{ id: `ask-${state.ref}`, effect: "ask" as const, secret: state.ref, ...on(state.ask) }]),
    ...(state.allow === "none"
      ? []
      : [
          {
            id: `allow-${state.ref}`,
            effect: "allow" as const,
            secret: state.ref,
            ...on(state.allow),
          },
        ]),
  ];
}

/** One key's answer for this run, worked out from its state alone. */
function expected(state: State, standing: boolean): "never" | "setting" | "rule" | "ask" {
  if (state.never !== "none") return "never";
  if (state.always && standing) return "setting";
  if (state.ask === "this" || state.ask === "any") return "ask";
  if (state.allow === "this") return "rule";
  return "ask";
}

describe("Always allowed in the saved decisions' order", () => {
  it("runs a use with no card only when every key is Always allowed or allowed for that run, and no Never covers one", async () => {
    const custody = disposableCustody();
    const keys = await RootKeys.open(custody, { initialize: true, hasRecords: false });
    if (typeof keys === "string") throw new Error(keys);
    const dir = scratchDir("secrets-always-bounded-");
    const authority = await ProtectedAuthority.load(dir, keys, custody);
    if (typeof authority === "string") throw new Error(authority);
    expect(
      await authority.save(
        authority.proposal({
          rules: STATES.flatMap(rulesOf),
          devices: [],
          alwaysAllowed: STATES.filter((state) => state.always).map((state) => state.ref),
        }).authority,
      ),
    ).toBe("stored");
    // The record read back from disk, as a restarted app reads it.
    const saved = await ProtectedAuthority.load(dir, keys, custody);
    if (typeof saved === "string") throw new Error(saved);

    const uses: State[][] = [
      ...STATES.map((one) => [one]),
      ...STATES.flatMap((first) => STATES.map((second) => [first, second])),
    ];
    let cases = 0;
    for (const use of uses) {
      for (const standing of [true, false]) {
        const answers = use.map((state) => expected(state, standing));
        const effect = answers.includes("never")
          ? "never"
          : answers.every((answer) => answer === "setting" || answer === "rule")
            ? "allow"
            : "ask";
        const evaluation = saved.evaluate(
          use.map((state) => state.ref),
          RUN,
          standing,
        );
        const label = `${use.map((state) => state.ref).join(" + ")} ${standing ? "" : "(policy off)"}`;
        expect(evaluation.effect, label).toBe(effect);
        expect(evaluation.allowedBy, label).toBe(
          effect === "allow" && answers.every((answer) => answer === "setting")
            ? "setting"
            : undefined,
        );
        cases += 1;
      }
    }
    expect(cases).toBe(2 * (STATES.length + STATES.length ** 2));
  });
});
