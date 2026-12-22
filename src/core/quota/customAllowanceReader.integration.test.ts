import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ownAllowance } from "../accounts/ownAccounts";
import { absentKeychain } from "../host";
import { fixture, input, vault } from "../pi/customApiAccountsFixture";
import { runAllowanceReader } from "./allowanceReader";
import { startHomeQuota } from "./homeQuota";

/**
 * An allowance reader on a custom connection (docs/custom-api.md, "An
 * allowance reader"), the reader-custom-connections part of the approved hub
 * allowance plan: the same reader field as Claude Code access, saved with the
 * connection's token command, whose reading makes the connection's models
 * read as measured, and which a 429 the connection's transport translated
 * asks at once.
 *
 * Real parts: the account vault and its custom connection owner, the
 * connection's transport and token command against a stand-in gateway, the
 * runner and the shell it starts, the home's allowance readings, its model
 * catalog and the refusal hold. Stand-ins: the gateway (a local server) and
 * the hub's answer (a file the reader script prints).
 */

// Integration (docs/test-cohorts.md): each case starts shells and a local server.
vi.setConfig({ testTimeout: 20_000 });

const NODE = JSON.stringify(process.execPath);
const MODEL = "operator-model";

/** The documented example reading (docs/quota.md), on the account-wide weekly window. */
function hubReading(leftPercent: number, resetsAt: number) {
  return {
    windows: [
      {
        id: "seven_day",
        left_percent: leftPercent,
        resets_at: new Date(resetsAt).toISOString(),
        window_seconds: 604_800,
      },
    ],
    plan: "Team hub",
  };
}

/** A home with one checked custom connection on a token command, and a hub whose answer the test sets. */
async function home() {
  const api = await fixture();
  const world = vault();
  const root = scratchDir("custom-reader-home-");
  const answer = join(root, "hub.json");
  const reader = (extra = "") => {
    const file = join(root, `reader${extra}.mjs`);
    writeFileSync(
      file,
      `import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(${JSON.stringify(answer)}, "utf8"));`,
    );
    return `${NODE} ${JSON.stringify(file)}`;
  };
  const hub = (reading: unknown) => writeFileSync(answer, JSON.stringify(reading));
  const connection = (allowanceReader?: string) => ({
    ...input(api.baseUrl),
    label: "Team hub",
    key: "",
    tokenCommand: { command: "printf hub-token-0001", refreshSeconds: 300 },
    ...(allowanceReader ? { allowanceReader } : {}),
  });
  let runs = 0;
  const served = { read: () => undefined, retryDeferred: async () => {} } as never;
  const allowance = ownAllowance(
    { vault: world.vault, served, readAccount: async () => {} },
    {
      access: async () => undefined,
      configDir: () => join(root, ".claude"),
      keychain: absentKeychain,
      mayAsk: true,
      reader: (command) => {
        runs += 1;
        return runAllowanceReader(command);
      },
    },
  );
  const homeQuota = startHomeQuota({
    standIns: {},
    db: freshDatabase(),
    own: { vault: world.vault, served, allowance },
    auth: { catalogModels: () => [] } as never,
    broadcast: () => {},
  });
  // As the app's services wire them (src/core/services.ts).
  world.vault.onAllowanceReaderChange((accountId) => homeQuota.readerChanged(accountId));
  world.vault.onCustomLimitRefused((accountId) => homeQuota.limitRefused(accountId));
  return {
    api,
    vault: world.vault,
    homeQuota,
    reader,
    hub,
    connection,
    runs: () => runs,
    async save(allowanceReader?: string) {
      const draft = world.vault.customPrepare(connection(allowanceReader));
      await world.vault.customCheck(draft.draftId ?? "", MODEL);
      return world.vault.customSave(draft.draftId ?? "", false);
    },
    row: (accountId: string) =>
      homeQuota.quota.latest()?.providers.find((provider) => provider.accountId === accountId),
    catalogRow: (providerId: string) =>
      homeQuota.quota
        .latestModels()
        ?.models.find((model) => model.provider === providerId && model.id === MODEL),
  };
}

describe("an allowance reader on a custom connection", () => {
  it("leaves a connection with no reader unread and out of the catalog, as before", async () => {
    const run = await home();
    const account = await run.save();
    await run.homeQuota.quota.refresh("demand");
    expect(run.row(account.id)).toBeUndefined();
    expect(run.catalogRow(account.providerId)).toBeUndefined();
    expect(run.runs()).toBe(0);
    // INF-9086: still listed on the first mate's allowance line so it can offer a reader.
    expect(run.homeQuota.allowanceRows()).toContainEqual({
      id: account.id,
      account: `${account.providerId}/Team hub`,
      allowance: expect.stringContaining(
        `not measured (account ${account.id}: custom connection with a token command and no allowance reader, reader offer none;`,
      ),
    });
  });

  it("reads the connection's allowance once it is saved with the token command, and its model joins the catalog as measured", async () => {
    const run = await home();
    const resetsAt = Date.now() + 2 * 24 * 3600_000;
    run.hub(hubReading(62, resetsAt));
    const account = await run.save(run.reader());
    await vi.waitFor(() =>
      expect(run.row(account.id)).toMatchObject({
        provider: account.providerId,
        status: "ok",
        plan: "Team hub",
        windows: [{ id: "seven_day", percentRemaining: 62, resetsAtMs: resetsAt }],
      }),
    );
    expect(run.catalogRow(account.providerId)).toMatchObject({ effectivePercentRemaining: 62 });
    expect(run.homeQuota.allowanceRows()).toContainEqual({
      id: account.id,
      account: `${account.providerId}/Team hub`,
      allowance: expect.stringMatching(/^62%/),
    });
    expect(JSON.stringify(run.homeQuota.allowanceRows())).not.toContain("no allowance reader");
  });

  it("refuses a reader on a connection with no token command", async () => {
    const run = await home();
    expect(() =>
      run.vault.customPrepare({
        ...input(run.api.baseUrl),
        allowanceReader: run.reader(),
      }),
    ).toThrow();
  });

  it("saves a reader-only edit with no request to the gateway, and reads with the new reader at once", async () => {
    const run = await home();
    const resetsAt = Date.now() + 2 * 24 * 3600_000;
    run.hub(hubReading(62, resetsAt));
    const account = await run.save(run.reader());
    await vi.waitFor(() => expect(run.row(account.id)?.status).toBe("ok"));
    const sent = run.api.requests.length;
    const runs = run.runs();

    const next = run.reader("-team");
    const edit = run.vault.customPrepare({
      ...run.connection(next),
      replaceAccountId: account.id,
    });
    expect(edit.models.map((model) => model.checked)).toEqual([true]);
    run.hub(hubReading(40, resetsAt));
    await run.vault.customSave(edit.draftId ?? "", false);
    expect(run.api.requests).toHaveLength(sent);
    expect(run.vault.allowanceReader(account.id)).toBe(next);
    await vi.waitFor(() =>
      expect(run.row(account.id)?.windows).toMatchObject([{ percentRemaining: 40 }]),
    );
    expect(run.runs()).toBeGreaterThan(runs);

    // Removing it leaves the allowance unknown again.
    const removed = run.vault.customPrepare({ ...run.connection(), replaceAccountId: account.id });
    await run.vault.customSave(removed.draftId ?? "", false);
    await vi.waitFor(() => expect(run.row(account.id)).toBeUndefined());
    expect(run.catalogRow(account.providerId)).toBeUndefined();
  });

  it("holds the connection after its gateway answers a turn with a 429 and the reading taken after it is spent", async () => {
    const run = await home();
    const resetsAt = Date.now() + 6 * 3600_000;
    run.hub(hubReading(30, resetsAt));
    const account = await run.save(run.reader());
    await vi.waitFor(() => expect(run.row(account.id)?.status).toBe("ok"));
    expect(run.vault.cutOff(account.id)).toBeUndefined();

    // The hub spent the week since; the gateway refuses the next turn.
    run.hub(hubReading(0, resetsAt));
    run.api.refuse(429);
    const runtime = await run.vault.runtimeFor(account.id);
    const model = runtime.getModel(account.providerId, MODEL);
    if (!model) throw new Error("Checked model is missing");
    const reply = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "Synthetic request", timestamp: Date.now() }],
    });
    expect(reply.stopReason).toBe("error");
    await vi.waitFor(() =>
      expect(run.vault.cutOff(account.id)).toMatchObject({ class: "no_headroom", resetsAt }),
    );

    // A reading with room ends the hold.
    run.api.refuse(200);
    run.hub(hubReading(25, resetsAt));
    await run.homeQuota.quota.refresh("demand");
    expect(run.vault.cutOff(account.id)).toBeUndefined();
  });

  it("holds nothing after a 429 when the reading taken after it shows room, whatever an older one said", async () => {
    const run = await home();
    const resetsAt = Date.now() + 6 * 3600_000;
    // The kept reading, taken before the refusal, says spent.
    run.hub(hubReading(0, resetsAt));
    const account = await run.save(run.reader());
    await vi.waitFor(() => expect(run.row(account.id)?.status).toBe("ok"));
    run.hub(hubReading(55, resetsAt));
    run.api.refuse(429);
    const runs = run.runs();
    const runtime = await run.vault.runtimeFor(account.id);
    const model = runtime.getModel(account.providerId, MODEL);
    if (!model) throw new Error("Checked model is missing");
    await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "Synthetic request", timestamp: Date.now() }],
    });
    await vi.waitFor(() => expect(run.runs()).toBe(runs + 1));
    await vi.waitFor(() =>
      expect(run.row(account.id)?.windows).toMatchObject([{ percentRemaining: 55 }]),
    );
    expect(run.vault.cutOff(account.id)).toBeUndefined();
  });
  it("holds nothing after a 429 when the reader reads nothing after it, though the kept reading said spent", async () => {
    const run = await home();
    const resetsAt = Date.now() + 6 * 3600_000;
    run.hub(hubReading(0, resetsAt));
    const account = await run.save(run.reader());
    await vi.waitFor(() => expect(run.row(account.id)?.status).toBe("ok"));
    // The hub now answers with something other than a reading.
    run.hub("hub is down");
    run.api.refuse(429);
    const runs = run.runs();
    const runtime = await run.vault.runtimeFor(account.id);
    const model = runtime.getModel(account.providerId, MODEL);
    if (!model) throw new Error("Checked model is missing");
    const reply = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "Synthetic request", timestamp: Date.now() }],
    });
    expect(reply.stopReason).toBe("error");
    await vi.waitFor(() => expect(run.runs()).toBe(runs + 1));
    await vi.waitFor(() =>
      expect(run.row(account.id)).toMatchObject({ stale: true, reason: "reader_unreadable" }),
    );
    expect(run.vault.cutOff(account.id)).toBeUndefined();
  });
});
