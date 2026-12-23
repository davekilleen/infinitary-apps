import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import { SECRETS_WORDS } from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { earlierAllow } from "../../../tests/helpers/earlierDecision";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProtectedSecrets } from "./protected";
import type { WorkingCopy } from "./recipient";
import { SecretsSettings } from "./settings";
import { workingCopyOf } from "./wiring";

// Intent: INF-7339's approved plan, piece 5: Always allow on a run inside a
// task's working copy recorded its paths by project and path inside it, so a
// later task of the same project runs the unchanged script and arguments with
// no card, while an edited script, other arguments or another project each
// raise a card, and decisions saved before keep matching. Since INF-15946's
// plan, part 1, Always allow sets the key to Always allowed instead, and
// decisions saved before keep matching, so each case starts from the decision
// an earlier build saved (`saveEarlierAllow`). Custody and confirmation are
// disposable stand-ins; `/bin/sh` and the scripts are real.

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;

/** The deploy script a project keeps: the same bytes in every task's copy. */
const DEPLOY = 'test -n "$KEY" && echo "$*" >> "$PWD/ran"\n';

/** Tasks of the website project, and one of another project, each with a working copy the app made. */
const REPOS: Record<string, string> = {
  "task-a": "repo-website",
  "task-b": "repo-website",
  "task-c": "repo-docs",
};

async function fixture(options: { workingCopies?: boolean } = {}) {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-for-project-");
  const worktrees = await realpath(scratchDir("secrets-for-project-worktrees-"));
  const cards: Raised[] = [];
  let confirms = 0;
  const workingCopy = (task: string): WorkingCopy | undefined => {
    const project = REPOS[task];
    return project ? { root: join(worktrees, task), project } : undefined;
  };
  const make = (copies: boolean) =>
    new SecretsSettings({
      open: (initialize) =>
        ProtectedSecrets.open({
          dir,
          custody,
          initialize,
          environment: () => ({}),
          ...(copies ? { workingCopy } : {}),
          authentication: {
            available: async () => true,
            confirm: async () => {
              confirms += 1;
              return true;
            },
          },
        }),
      raise: (card) => {
        cards.push(card);
      },
      withdraw: () => {},
      changed: () => {},
      taskOpen: () => true,
      taskTitle: (task) => task,
    });
  let settings = make(options.workingCopies ?? true);
  await settings.put({
    ref: "deploy-key",
    label: "Deploy key",
    value: "invented-deploy-token",
    expectedVersion: 0,
    expectedRevision: null,
    environment: "",
  });
  /** A task's working copy with the project's deploy script in it. */
  const copy = async (task: string, script = DEPLOY) => {
    const root = join(worktrees, task);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "deploy.sh"), script);
    return root;
  };
  const run = (task: string, id: string, cwd: string, args: string[]) =>
    settings.commandFor({ task }).inject({
      id,
      reason: "Deploy the website to staging",
      cwd,
      argv: ["/bin/sh", join(cwd, "deploy.sh"), ...args],
      env: { KEY: "deploy-key" },
    });
  const state = async (request: string) =>
    (await settings.view()).uses.find((use) => use.request === request)?.state ??
    (await settings.view()).history.find((item) => item.request === request)?.state;
  const completed = (request: string) =>
    vi.waitFor(async () => expect(await state(request)).toBe("completed"));
  /**
   * The decision a build from before Always allowed saved for this waiting
   * use's run, then the use allowed once, as that build's Always allow did.
   */
  const always = async (request: string) => {
    const owner = await settings.ready();
    if (!owner) throw new Error("Secrets did not open.");
    const save = earlierAllow(owner.protected, request);
    const effect = cards.at(-1)?.actions.find((one) => one.label === SECRETS_WORDS.once)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error("No Only this time on the card.");
    await settings.decide(effect.arg);
    await completed(request);
    await save();
  };
  return {
    get settings() {
      return settings;
    },
    /** The app starting again, as the version that knows working copies. */
    restart: () => {
      settings = make(true);
    },
    cards,
    copy,
    run,
    state,
    completed,
    always,
    confirms: () => confirms,
    ran: async (root: string) => (await readFile(join(root, "ran"), "utf8").catch(() => "")).trim(),
    saved: async () => (await settings.view()).rules.length,
  };
}

describe("a decision saved before Always allowed, inside a working copy", () => {
  it("lets a later task of the same project run the unchanged script and arguments with no card", async () => {
    const f = await fixture();
    const a = await f.copy("task-a");
    const first = await f.run("task-a", "deploy-a", a, ["--staging"]);
    expect(first.state).toBe("waiting");
    await f.always(first.request);
    await f.completed(first.request);
    await vi.waitFor(async () => expect(await f.saved()).toBe(1));
    const cards = f.cards.length;
    const confirms = f.confirms();

    const b = await f.copy("task-b");
    const input = {
      cwd: b,
      argv: ["/bin/sh", join(b, "deploy.sh"), "--staging"],
      env: { KEY: "deploy-key" },
    };
    expect(await f.settings.commandFor({ task: "task-b" }).check(input)).toMatchObject({
      decision: "allow",
    });
    const later = await f.run("task-b", "deploy-b", b, ["--staging"]);
    expect(later.state).not.toBe("waiting");
    await f.completed(later.request);
    expect(await f.ran(b)).toBe("--staging");
    expect(f.cards).toHaveLength(cards);
    expect(f.confirms()).toBe(confirms);
  });

  it("still asks for an edited script, other arguments, another project or a folder outside the task's working copy", async () => {
    const f = await fixture();
    const a = await f.copy("task-a");
    const first = await f.run("task-a", "deploy-a", a, ["--staging"]);
    await f.always(first.request);
    await f.completed(first.request);
    await vi.waitFor(async () => expect(await f.saved()).toBe(1));

    const b = await f.copy("task-b");
    expect((await f.run("task-b", "other-args", b, ["--production"])).state).toBe("waiting");
    const c = await f.copy("task-c");
    expect((await f.run("task-c", "other-project", c, ["--staging"])).state).toBe("waiting");
    const elsewhere = await realpath(scratchDir("secrets-for-project-elsewhere-"));
    await writeFile(join(elsewhere, "deploy.sh"), DEPLOY);
    expect((await f.run("task-b", "not-a-copy", elsewhere, ["--staging"])).state).toBe("waiting");
    await f.copy("task-b", `${DEPLOY}echo edited >> "$PWD/ran"\n`);
    expect((await f.run("task-b", "edited", b, ["--staging"])).state).toBe("waiting");
    expect(await f.ran(b)).toBe("");
    expect(await f.ran(c)).toBe("");
  });

  it("keeps a decision saved before it, bound to its folder, matching the same run", async () => {
    const f = await fixture({ workingCopies: false });
    const a = await f.copy("task-a");
    const first = await f.run("task-a", "deploy-a", a, ["--staging"]);
    await f.always(first.request);
    await f.completed(first.request);
    await vi.waitFor(async () => expect(await f.saved()).toBe(1));

    f.restart();
    const cards = f.cards.length;
    const again = await f.run("task-a", "deploy-a-again", a, ["--staging"]);
    await f.completed(again.request);
    expect(f.cards).toHaveLength(cards);
    expect(await f.ran(a)).toBe("--staging\n--staging");
    // It named one folder, so another task's copy still asks.
    const b = await f.copy("task-b");
    expect((await f.run("task-b", "deploy-b", b, ["--staging"])).state).toBe("waiting");
  });
});

describe("a task's working copy for Secrets", () => {
  const worktrees = "/Users/someone/Library/Application Support/infinitary/worktrees";

  it("is the folder the app made for a task of a project, and nothing else", () => {
    expect(
      workingCopyOf(
        { repoId: "repo-website", worktreeDir: join(worktrees, "f0e8a058") },
        worktrees,
      ),
    ).toEqual({ root: join(worktrees, "f0e8a058"), project: "repo-website" });
    // Built in place: the task works in the project's own folder.
    expect(
      workingCopyOf(
        { repoId: "repo-website", worktreeDir: "/Users/someone/code/website" },
        worktrees,
      ),
    ).toBeUndefined();
    // A folder deeper inside the working copies' folder is not a task's copy.
    expect(
      workingCopyOf(
        { repoId: "repo-website", worktreeDir: join(worktrees, "f0e8a058", "nested") },
        worktrees,
      ),
    ).toBeUndefined();
    // A workspace task with no project.
    expect(
      workingCopyOf({ repoId: null, worktreeDir: join(worktrees, "f0e8a058") }, worktrees),
    ).toBeUndefined();
    expect(workingCopyOf(undefined, worktrees)).toBeUndefined();
  });
});
