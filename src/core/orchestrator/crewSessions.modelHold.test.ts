import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { expect, it } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reboot,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { fakeBinding } from "../../../tests/helpers/fakeSession";
import type { Router } from "../routing/router";
import type { SessionSpec } from "../session/session";
import { ModelWaitError } from "./moveErrors";

fakeCrewTimersEachTest();

// Issue #1552: a later message and a reopened session must respect the same hold.
it("does not open the saved conversation when its account becomes held during binding", async () => {
  const model = { provider: CLAUDE_PROVIDER_ID, id: "claude-fable-5-2" };
  const original = fakeCrewmate({ model });
  const accounts = {
    selectForSpawn: () => "acct_max",
    reselectForResume: () => ({ accountId: "acct_max", changed: false }),
    labelOf: () => undefined,
  };
  const h = setup(original, { routedModel: model, accounts });
  const { taskId, started } = await h.supervisor.intake.commission({
    title: "Review the checkout flow",
    intent: intentOf("Review the checkout flow and report."),
  });
  await started;
  await tick();
  await endTurn(original, taskId, "Reviewed the payment retries.");
  const before = h.tasks.get(taskId);
  await h.supervisor.disposeAll();

  let standing: { since: number; resetsAt: number } | undefined;
  let providerRefuses = true;
  const opened: SessionSpec[] = [];
  const resumed = fakeCrewmate({ model });
  const fresh = reboot(
    h,
    async (spec) => {
      opened.push(spec);
      return resumed;
    },
    {
      router: h.router as unknown as Router,
      accounts,
      bind: async (account) => {
        if (providerRefuses)
          standing = { since: Date.now(), resetsAt: Date.now() + 60 * 60 * 1000 };
        return fakeBinding(account);
      },
      serveability: {
        cutOff: () => undefined,
        providerName: () => "Claude",
        modelHeld: (account, id) =>
          account === "acct_max" && id === model.id ? standing : undefined,
      },
    },
  );
  try {
    await expect(fresh.sessions.resumeTask(taskId, "lane-resume")).rejects.toBeInstanceOf(
      ModelWaitError,
    );
    expect(opened).toHaveLength(0);
    expect(h.tasks.get(taskId)).toMatchObject({
      accountId: "acct_max",
      sessionFile: before?.sessionFile,
      worktreeDir: before?.worktreeDir,
    });

    providerRefuses = false;
    standing = undefined;
    await fresh.sessions.resumeTask(taskId, "lane-resume");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ model, binding: { accountId: "acct_max" } });
  } finally {
    await fresh.disposeAll();
  }
});
