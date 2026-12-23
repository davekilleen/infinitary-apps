/**
 * The ask: a Codex account whose allowance is used up is marked so, with its
 * reset, as a Claude account is, so new starts and retries stop going to it.
 * Before, both of the refusals below were saved as plain text: crewmates tried
 * the empty account again every few minutes, and new ones were started on it.
 *
 * Real parts: a crewmate's Pi session with Pi's own Codex adapter, the
 * account vault, the allowance rule and the account selector. Stand-in: the
 * Codex service, answering with the refusals the real one sends (the event's
 * shape is the open-source Codex client's own, its `responses_websocket.rs`).
 */
import { join } from "node:path";
import type { CutOff } from "@shared/authFailure";
import type { QuotaSnapshotView } from "@shared/quota";
import { afterEach, describe, expect, it } from "vitest";
import {
  seedAccountAuth,
  seedAccountRegistry,
  seedAccountStore,
} from "../../../tests/e2e/accountFixtures";
import {
  type CodexAnswer,
  type CodexRequest,
  type CodexStandIn,
  codexStandInRuntime,
  startCodexStandIn,
} from "../../../tests/helpers/codexDialect";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ownAllowance } from "../accounts/ownAccounts";
import { absentKeychain } from "../host";
import { appPathsFor } from "../paths";
import { AccountSelector } from "../routing/accountRouter";
import type { ModelSession, SessionEvent } from "../session/session";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { AccountVault } from "./accountVault";
import { catalogRefreshesSettled } from "./modelRuntime";
import { createPiSessionFactory } from "./session";

const PROVIDER = "openai-codex";
/** A 272,000-token window. */
const MODEL = "gpt-5.6-sol";
const MINUTE = 60_000;
/** Three days on, on a whole second as the service names it. */
const RESET = Math.floor(Date.now() / 1000) * 1000 + 3 * 24 * 60 * MINUTE;

const LIMIT_EVENT = {
  type: "usage_limit_reached",
  message: "The usage limit has been reached",
  plan_type: "pro",
};

let service: CodexStandIn | undefined;
let opened: ModelSession | undefined;
afterEach(async () => {
  opened?.dispose();
  await opened?.closed();
  await catalogRefreshesSettled();
  await service?.close();
  opened = undefined;
  service = undefined;
});

/** The failure a crewmate's last turn ends in when the service answers so. */
async function failedTurn(
  answer: CodexAnswer | ((request: CodexRequest) => CodexAnswer),
  prompts = ["go on"],
) {
  service = await startCodexStandIn(typeof answer === "function" ? answer : () => answer);
  const root = scratchDir("infinitary-codex-limit-");
  const runtime = await codexStandInRuntime(service.url, join(root, "store"), PROVIDER, MODEL);
  opened = await createPiSessionFactory({ agentDir: join(root, "pi") }).open(
    codingSpec({
      binding: { backend: "pi", runtime },
      cwd: root,
      model: { provider: PROVIDER, id: MODEL },
      recordDir: join(root, "sessions"),
    }),
  );
  const events: SessionEvent[] = [];
  opened.subscribe((event) => events.push(event));
  for (const prompt of prompts) await opened.prompt(prompt);
  const failed = events.find((event) => event.type === "turn_failed");
  if (failed?.type !== "turn_failed") throw new Error("the turn did not fail");
  return failed;
}

/** A home with two Codex sign-ins; `reading` is the first one's last allowance reading. */
function twoAccounts(reading: { percentRemaining: number; resetsAtMs: number }) {
  const dataDir = scratchDir("infinitary-codex-accounts-");
  for (const id of ["acct_first", "acct_second"]) {
    seedAccountStore(dataDir, PROVIDER, id);
    seedAccountAuth(dataDir, PROVIDER, id, {});
  }
  seedAccountRegistry(
    dataDir,
    ["acct_first", "acct_second"].map((id, index) => ({
      id,
      providerId: PROVIDER,
      kind: "subscription_oauth",
      label: id,
      enabled: true,
      createdAt: index + 1,
    })),
  );
  const vault = AccountVault.create(appPathsFor(dataDir));
  const row = (accountId: string, percentRemaining: number, resetsAtMs: number) => ({
    provider: "codex" as const,
    label: "Codex",
    accountId,
    status: "ok" as const,
    stale: false,
    windows: [
      { id: "weekly", label: "weekly", percentRemaining, resetsAtMs, windowSeconds: 604_800 },
    ],
  });
  const latest: QuotaSnapshotView = {
    generatedAt: new Date().toISOString(),
    fetchedAt: Date.now(),
    providers: [
      row("acct_first", reading.percentRemaining, reading.resetsAtMs),
      row("acct_second", 5, RESET),
    ],
  };
  const allowance = ownAllowance(
    {
      vault,
      served: { read: () => undefined, retryDeferred: async () => {} } as never,
      readAccount: async () => {},
    },
    {
      access: async () => undefined,
      configDir: () => join(dataDir, "claude"),
      keychain: absentKeychain,
      mayAsk: false,
    },
  );
  const selector = new AccountSelector({
    pool: vault,
    quota: { latest: () => latest },
    flagshipAccountId: () => null,
    decisions: new DecisionStore(openInMemoryDatabase()),
  });
  return {
    vault,
    note: (cutOff: CutOff) => allowance.noteCutOff("acct_first", cutOff, latest),
    next: () => selector.crewAccount(PROVIDER, undefined),
  };
}

describe("a Codex turn refused because the allowance is used up", () => {
  it("ends as a spent allowance with the reset the service's event names, and the next start takes the other account", async () => {
    const failed = await failedTurn({ failed: { ...LIMIT_EVENT, resets_at: RESET / 1000 } });
    expect(failed.error).toBe("Codex error: The usage limit has been reached");
    expect(failed.cutOff).toEqual({ class: "no_headroom", resetsAt: RESET });

    // The account's last reading still shows more room than the other's.
    const home = twoAccounts({ percentRemaining: 60, resetsAtMs: RESET });
    expect(home.next()).toBe("acct_first");
    home.note(failed.cutOff as CutOff);
    expect(home.vault.cutOff("acct_first")).toMatchObject({
      class: "no_headroom",
      resetsAt: RESET,
    });
    expect(home.next()).toBe("acct_second");
  });

  it("takes the reset from the account's own reading when the event names none", async () => {
    const failed = await failedTurn({ failed: LIMIT_EVENT });
    expect(failed.cutOff).toEqual({ class: "no_headroom" });

    const home = twoAccounts({ percentRemaining: 1, resetsAtMs: RESET - MINUTE });
    home.note(failed.cutOff as CutOff);
    expect(home.vault.cutOff("acct_first")).toMatchObject({ resetsAt: RESET - MINUTE });
  });

  it("reads the reset from the time Pi's sentence names when the refusal is an HTTP answer", async () => {
    const failed = await failedTurn({
      refused: {
        status: 429,
        message: LIMIT_EVENT.message,
        fields: { ...LIMIT_EVENT, resets_at: RESET / 1000 },
      },
    });
    expect(failed.error).toMatch(
      /^You have hit your ChatGPT usage limit \(pro plan\)\. Try again in ~\d+ min\.$/,
    );
    expect(failed.cutOff?.class).toBe("no_headroom");
    // Never before the reset, and at most the two minutes Pi's rounding costs after it.
    expect(failed.cutOff?.resetsAt).toBeGreaterThanOrEqual(RESET);
    expect(failed.cutOff?.resetsAt).toBeLessThanOrEqual(RESET + 2 * MINUTE);
  });

  it("ends as a spent allowance when the summary a full conversation needs first is what was refused", async () => {
    // Two fit the window and a third does not, so the third is preceded by a summary.
    const update = "The crew verified the saved draft and re-ran the checks.\n".repeat(7_000);
    const failed = await failedTurn(
      (request) =>
        request.summary
          ? { failed: { ...LIMIT_EVENT, resets_at: RESET / 1000 } }
          : { text: "Aye.", stop: "complete" },
      [update, update, update],
    );
    expect(failed.error).toBe(
      "Summarization failed: Codex error: The usage limit has been reached",
    );
    expect(failed.cutOff).toEqual({ class: "no_headroom", resetsAt: RESET });
  });

  it("holds for a minute when the service names a reset already past", async () => {
    const before = Date.now();
    const failed = await failedTurn({
      failed: { ...LIMIT_EVENT, resets_at: Math.floor(before / 1000) - 5 },
    });
    expect(failed.cutOff?.resetsAt).toBeGreaterThanOrEqual(before + MINUTE);
  });

  it("leaves a passing rate limit an ordinary failed turn, over the stream and over HTTP", async () => {
    const message = "Rate limit reached. Try again shortly.";
    const streamed = await failedTurn({ failed: { code: "rate_limit_exceeded", message } });
    expect(streamed.cutOff).toBeUndefined();
    opened?.dispose();
    await opened?.closed();
    await service?.close();
    const refused = await failedTurn({ refused: { status: 429, message } });
    // Pi writes the same sentence for it, without a time.
    expect(refused.error).toBe("You have hit your ChatGPT usage limit.");
    expect(refused.cutOff).toBeUndefined();
  });
});
