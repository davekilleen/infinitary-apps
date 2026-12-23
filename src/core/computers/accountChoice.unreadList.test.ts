import { join } from "node:path";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { QuotaSnapshotView } from "@shared/quota";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AccountBackend, statusFromHealth } from "../accounts/accountBackend";
import { CLAUDE_HAIKU_CATALOG_VERSION, type ClaudeModelRow } from "../claude/claudeModelCatalog";
import { acquireSessionLease, resetStoreLeasesForTest } from "../claude/claudeStoreLease";
import { createAccountStore } from "../models/accountStore";
import { startHomeRouting } from "../routing/homeRouting";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { servedLists, signInsReport } from "./signInsReport";

// The ask: new crew work goes to an account with room. An account whose model
// list could not be read, because a live session held its store, serves the
// shipped list meanwhile, which says nothing about a model newer than the app;
// it stays in the choice when a sibling's list names that model
// (docs/quota.md, "Which account serves").

const NOW = Date.parse("2026-12-03T12:00:00Z");
const DEVICE = "mac-mini";
/** A model newer than any the app ships, which only a read list can name. */
const NEWER = "claude-opus-9-1";

const ROWS: ClaudeModelRow[] = [
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5" },
  // A row under its own id: an answer of aliases only is refused as the built-in picker's.
  { value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8", displayName: "Opus 4.8" },
];
const NEWER_ROWS: ClaudeModelRow[] = [
  { value: NEWER, resolvedModel: NEWER, displayName: "Opus 9.1" },
  ...ROWS,
];

/** Each made-up account's own folder: a name for its store's lease, never written to. */
const folderOf = (accountId: string) => join("/made-up-claude-folders", accountId);

const credential: AccountBackend = {
  id: "claude",
  authTypes: () => ["oauth"],
  login: async () => {},
  logout: async () => undefined,
  health: async () => ({
    state: "healthy",
    authType: "oauth",
    stamp: { login: "made-up-login", written: "file:1", client: CLAUDE_HAIKU_CATALOG_VERSION },
  }),
  renew: async () => ({ outcome: "renewed" }),
  status: async () => statusFromHealth({ state: "healthy", authType: "oauth" }),
  binding: ({ accountId }) => ({ via: "own-folder", configDir: folderOf(accountId) }),
};
const bridge = { prompt: async () => "answer", notify: () => {}, openExternal: async () => {} };

afterEach(() => resetStoreLeasesForTest());

/**
 * Two Claude accounts, the roomy one's store held by a live session while
 * both lists are read, and every computer's selectors over them.
 */
async function heldWhileRead(roomyRows: ClaudeModelRow[]) {
  const dir = scratchDir("account-choice-unread-");
  let roomy = "";
  const store = createAccountStore(
    { accountsDir: join(dir, "accounts") },
    {
      backends: [credential],
      packaged: false,
      claudeConfigDir: () => folderOf("default"),
      claudeList: {
        read: async (configDir) => (configDir === folderOf(roomy) ? roomyRows : NEWER_ROWS),
        clientVersion: async () => CLAUDE_HAIKU_CATALOG_VERSION,
      },
      rail: { protectedIds: () => [] },
    },
  );
  const { vault, served } = store;
  roomy = (await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge)).id;
  const nearlyEmpty = (await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge)).id;
  for (const id of [roomy, nearlyEmpty]) await vault.status(id, { refresh: true });
  const release = await acquireSessionLease(folderOf(roomy));
  await served.refreshAll();

  const allowance = (): QuotaSnapshotView => ({
    generatedAt: new Date(NOW).toISOString(),
    fetchedAt: NOW,
    providers: [
      { id: roomy, left: 80 },
      { id: nearlyEmpty, left: 4 },
    ].map(({ id, left }) => ({
      provider: "claude",
      label: "Claude",
      accountId: id,
      status: "ok" as const,
      stale: false,
      windows: [
        {
          id: "five_hour",
          label: "5h",
          percentRemaining: left,
          resetsAtMs: NOW + 3_600_000,
          windowSeconds: 5 * 3600,
        },
      ],
    })),
  });
  const sayAgain = () =>
    signInsReport({ vault, providers: () => [], allowance, ...servedLists(served) });
  let report = await sayAgain();
  const db = openInMemoryDatabase();
  // The home's own wiring; one report stands for a computer holding the same accounts.
  const { selectors, attachComputerSignIns } = startHomeRouting({
    vault,
    served,
    settings: new SettingsStore(db),
    ledger: new DecisionStore(db),
    quota: { latest: allowance, latestModels: () => undefined } as never,
    auth: { customProviderModels: () => [], modelRuntime: undefined } as never,
    placedWork: { prepare: async () => undefined } as never,
    tasks: { get: () => undefined, onChange: () => () => {} },
    ticker: { now: () => NOW, register: () => {} } as never,
    servedStarters: { refresh: async () => {} } as never,
  });
  attachComputerSignIns({ view: () => [], lastSaid: () => report });
  return {
    roomy,
    nearlyEmpty,
    selectors,
    readAgain: async () => {
      release();
      await served.retryDeferred();
      expect(served.read(roomy)).toBeDefined();
      report = await sayAgain();
    },
  };
}

describe.each([
  ["the home", null],
  ["a computer that runs work", DEVICE],
])("an account on %s whose model list a live session kept unread", (_name, deviceId) => {
  it("takes work on a newer model its sibling's list names, having more room", async () => {
    const { roomy, selectors } = await heldWhileRead(NEWER_ROWS);
    expect(
      await selectors.at(deviceId).selectForSpawn("task", CLAUDE_PROVIDER_ID, { model: NEWER }),
    ).toBe(roomy);
  });

  it("leaves the choice once its list is read and lacks the model", async () => {
    const { nearlyEmpty, selectors, readAgain } = await heldWhileRead(ROWS);
    await readAgain();
    expect(
      await selectors.at(deviceId).selectForSpawn("task", CLAUDE_PROVIDER_ID, { model: NEWER }),
    ).toBe(nearlyEmpty);
  });
});
