import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import {
  SECRET_APPROVAL_CARD_WORDS,
  SECRETS_WORDS,
  type SecretDecisionNotKept,
} from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { fixture, INPUT } from "../../../tests/helpers/settingsHome";
import { saveDecision } from "./answersForUse";
import type { Authority } from "./authority";
import type { ProtectedSecrets } from "./protected";

// Intent: Always allow starts its run before it saves the decision (since
// INF-15946's plan, part 1, the secrets set to Always allowed). When the
// save then failed, Settings blamed the person ("your decisions changed while
// it ran") for a store that answered locked, and said "No access was granted"
// for a write that threw, though the program had already run with the secret.
// Settings now says the run was allowed and why no decision was kept, and a
// failed write still retires Secrets until the next start, which settles it.
// Custody and the system confirmation are disposable stand-ins; each program
// is a real one this computer runs.

type Failure = "locked" | "throws";

/**
 * Secrets with a deploy key, a script that notes each run that received it,
 * and `fail`, which makes the next authority-head write, the save Always
 * allow makes once its run has begun, answer as a locking store does or
 * throw as a native write whose outcome is unknown does.
 */
async function home() {
  const f = fixture();
  await f.settings.put({ ...INPUT, ref: "deploy", label: "Deploy key", environment: "Staging" });
  const cwd = await realpath(f.dir);
  const ran = join(cwd, "ran");
  const script = join(cwd, "deploy.sh");
  // i18n-exempt: the test script's own shell text, never shown to a person
  await writeFile(script, `test -n "$DEPLOY_TOKEN" && echo "$*" >> "${ran}"\n`);
  const run = (task: string, arg: string) =>
    f.settings.commandFor({ task }).inject({
      id: `${task}${arg}`,
      reason: "Deploy the website",
      cwd,
      argv: ["/bin/sh", script, arg],
      env: { DEPLOY_TOKEN: "deploy" },
    });
  const write = f.custody.write.bind(f.custody);
  const fail = (how: Failure) => {
    f.custody.write = async (slot, bytes) => {
      if (slot !== "authority-head") return write(slot, bytes);
      if (how === "throws") throw new Error("The native Secrets write outcome is unknown.");
      f.custody.state = "locked";
      return "locked";
    };
  };
  const completed = (requests: readonly string[]) =>
    vi.waitFor(async () => {
      const view = await f.settings.view();
      const state = (request: string) =>
        view.uses.find((use) => use.request === request)?.state ??
        view.history.find((item) => item.request === request)?.state;
      expect(requests.map(state)).toEqual(requests.map(() => "completed"));
    });
  return {
    f,
    run,
    fail,
    completed,
    ran: async () => (await readFile(ran, "utf8").catch(() => "")).trim().split("\n").sort(),
  };
}

const SAID: Record<Failure, SecretDecisionNotKept> = { locked: "locked", throws: "unconfirmed" };

describe("Always allow whose decision could not be saved", () => {
  it.each(["locked", "throws"] as const)(
    "says the run was allowed and why no decision was kept when the save %s",
    async (how) => {
      const h = await home();
      const use = await h.run("deploy-task", "--staging");
      expect(use.state).toBe("waiting");
      h.fail(how);
      await h.f.click(SECRETS_WORDS.always);
      await h.completed([use.request]);
      expect(await h.ran()).toEqual(["--staging"]);
      const view = await h.f.settings.view();
      expect(view.message).toBe(SECRET_APPROVAL_CARD_WORDS.notKept(SAID[how]));
      expect(view.message).not.toBe(SECRET_APPROVAL_CARD_WORDS.notKept("changed"));
      expect(view.message).not.toBe(SECRETS_WORDS.unavailable);
      expect(view.rules).toEqual([]);
      expect(view.alwaysAllowed ?? []).toEqual([]);
    },
  );

  it("leaves Secrets unavailable after a save that threw, as before, until the next start", async () => {
    const h = await home();
    const use = await h.run("deploy-task", "--staging");
    h.fail("throws");
    await h.f.click(SECRETS_WORDS.always);
    await h.completed([use.request]);
    expect((await h.f.settings.view()).availability).toBe("unavailable");
    expect((await h.run("other-task", "--staging")).state).toBe("unavailable");
  });

  // Intent: once that write has stopped Secrets, Settings stops offering
  // Unlock or check again, which cannot bring it back in this process, and
  // names only restarting Infinitary.
  it("marks the view for a restart after a save that threw, and Unlock answers only with the restart", async () => {
    const h = await home();
    const use = await h.run("deploy-task", "--staging");
    h.fail("throws");
    await h.f.click(SECRETS_WORDS.always);
    await h.completed([use.request]);
    expect((await h.f.settings.view()).restart).toBe(true);
    const after = await h.f.settings.action({ kind: "unlock" });
    expect(after.message).toBe(m.settingsSecretsRestartToUse());
    expect(after.restart).toBe(true);
    expect(after.availability).toBe("unavailable");
  });

  it("does not mark the view for a restart when the store answered locked", async () => {
    const h = await home();
    const use = await h.run("deploy-task", "--staging");
    h.fail("locked");
    await h.f.click(SECRETS_WORDS.always);
    await h.completed([use.request]);
    expect((await h.f.settings.view()).restart).toBeUndefined();
  });

  it.each(["locked", "throws"] as const)(
    "says the same on a card listing several uses when the save %s",
    async (how) => {
      const h = await home();
      const a = await h.run("task-a", "--staging");
      const b = await h.run("task-b", "--production");
      const card = h.f.cards.at(-1);
      expect(card?.title).toBe("Give secrets to 2 programs?");
      h.fail(how);
      await h.f.click(SECRETS_WORDS.always, card);
      await h.completed([a.request, b.request]);
      expect(await h.ran()).toEqual(["--production", "--staging"]);
      const view = await h.f.settings.view();
      expect(view.message).toBe(SECRET_APPROVAL_CARD_WORDS.notKept(SAID[how]));
      expect(view.rules).toEqual([]);
      expect(view.alwaysAllowed ?? []).toEqual([]);
    },
  );
});

describe("what Always allow says once its run has begun", () => {
  type Saved = Awaited<ReturnType<ProtectedSecrets["saveAuthority"]>>;
  const authority: Authority = { home: "home", revision: 1, rules: [], devices: [] };
  const said = (saveAuthority: () => Promise<Saved>) =>
    saveDecision({ saveAuthority }, authority, {});
  const answers: [Saved, string][] = [
    ["stored", SECRET_APPROVAL_CARD_WORDS.allowed],
    ["invalid", SECRET_APPROVAL_CARD_WORDS.notKept("changed")],
    ["locked", SECRET_APPROVAL_CARD_WORDS.notKept("locked")],
    ["unavailable", SECRET_APPROVAL_CARD_WORDS.notKept("unavailable")],
    ["refused", SECRET_APPROVAL_CARD_WORDS.notKept("late")],
  ];

  it.each(answers)("a save that answers %s says so", async (answer, words) => {
    expect(await said(async () => answer)).toBe(words);
  });

  it("a save that throws says Secrets could not confirm it, never that no access was granted", async () => {
    expect(
      await said(async () => {
        throw new Error("The native Secrets write outcome is unknown.");
      }),
    ).toBe(SECRET_APPROVAL_CARD_WORDS.notKept("unconfirmed"));
  });
});
