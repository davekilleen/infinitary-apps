import type { AccountAttachment } from "@core/orchestrator/crewSupervisorOptions";
import type { AccountServeability } from "@core/orchestrator/idleAccountHolds";
import type { ModelSession, SessionSpec } from "@core/session/session";
import { offeringKey } from "@shared/modelSlots";
import { expect, vi } from "vitest";
import { type FakeCrewmate, fakeCrewmate, intentOf, setup } from "./crewHarness";
import { grok, levelPoolRouter, mini, sol, sonnet } from "./levelPool";

/** The newest routing row's model and reasons for the task. */
export function newestRouting(h: ReturnType<typeof setup>, taskId: string) {
  const row = h.db
    .prepare(
      "SELECT provider, model, served, reasons_json FROM decisions WHERE kind = 'routing' AND task_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(taskId) as { provider: string; model: string; served: string; reasons_json: string };
  return {
    model: `${row.provider}/${row.model}`,
    served: row.served,
    reasons: JSON.parse(row.reasons_json) as string[],
  };
}

/**
 * A Hard task started on Grok, the pool's roomiest Hard model, on the Grok
 * account `acct-grok`; every crewmate the host opens answers on the model
 * its spec asked for and is kept in `opened`.
 */
export async function startedOnGrok(
  extras: {
    serveability?: AccountServeability;
    runOutTarget?: (
      taskId: string,
      provider: string,
      from: string,
      model: string,
    ) => string | undefined;
    allowsTask?: (accountId: string, taskId: string) => boolean;
    /** The account surface itself, in place of the stand-in the two above shape. */
    accounts?: AccountAttachment;
  } = {},
) {
  const left = new Map([
    [offeringKey(grok), 90],
    [offeringKey(sol), 60],
    [offeringKey(sonnet), 40],
    [offeringKey(mini), 90],
  ]);
  const opened: FakeCrewmate[] = [];
  const opens: SessionSpec[] = [];
  const open = vi.fn(async (spec: SessionSpec) => {
    opens.push(spec);
    const crewmate = fakeCrewmate({
      model: spec.model ?? grok,
      sessionId: `s-${opened.length + 1}`,
      resume: { backend: "pi", sessionFile: `/tmp/s-${opened.length + 1}.jsonl` },
    });
    opened.push(crewmate);
    return crewmate as ModelSession;
  });
  // A start opens nothing on a spent account, so the account holds what
  // `serveability` says only from the task's first conversation on.
  const held = extras.serveability;
  const serveability: AccountServeability | undefined = held && {
    ...held,
    cutOff: (accountId) => (opened.length > 0 ? held.cutOff(accountId) : undefined),
    modelHeld: (accountId, model) =>
      opened.length > 0 ? held.modelHeld?.(accountId, model) : undefined,
  };
  const h = setup(fakeCrewmate(), {
    realRouter: (db) => levelPoolRouter(db, left),
    open,
    accounts: extras.accounts ?? {
      selectForSpawn: (_taskId, provider) =>
        provider === grok.provider ? "acct-grok" : `acct-${provider}`,
      reselectForResume: (_taskId, accountId) => ({
        ...(accountId ? { accountId } : {}),
        changed: false,
      }),
      labelOf: (accountId) => accountId,
      ...(extras.runOutTarget ? { runOutTarget: extras.runOutTarget } : {}),
      ...(extras.allowsTask ? { allowsTask: extras.allowsTask } : {}),
    },
    ...(serveability ? { serveability } : {}),
  });
  const { taskId } = await h.supervisor.intake.commission({
    title: "Build the meter",
    intent: intentOf("build the meter"),
    shape: { intelligence: "high" },
  });
  await vi.waitFor(() => expect(opened[0]?.promptCalls).toHaveLength(1));
  expect(h.tasks.get(taskId)?.model).toBe(offeringKey(grok));
  return { ...h, taskId, left, opened, opens };
}
