/**
 * Recovery of an account's lanes beside turns other deliveries start there
 * (`AccountHolds.laneHanded`; docs/inbox.md, "A lane on a withheld account").
 * The intent is the task's own: the wake lists as going on the tasks that
 * really do, and no task waits on another's turn unless pictures are loading.
 */

import { describe, expect, it, vi } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewTimersEachTest,
  readPrompt,
} from "../../../tests/helpers/crewHarness";
import { idleLadderHarness, minutes, settle } from "../../../tests/helpers/idleLadderHarness";
import { solidPng } from "../../../tests/helpers/images";
import * as attachments from "../attachments";
import type { CrewSupervisor } from "./crewSupervisor";
import {
  CLAUDE_ACCOUNT,
  leaveNextPromptUnread,
  restartOnLogin,
  signedOutLanes,
} from "./recoveryInputs.fixture";

fakeCrewTimersEachTest();

describe("recovery beside a job's end on the same lanes", () => {
  const { clock, hostClock, stopped } = idleLadderHarness();
  const backWakes = (ops: string[]) => ops.filter((line) => line.includes("is answering again"));

  /** Two lanes on one login, whose sessions leave a prompt unread once `delay` is set. */
  async function lanes() {
    const awaiting: FakeCrewmate[] = [];
    const held = { delay: false };
    const pair = await signedOutLanes({ clock, stopped }, (mate) => {
      if (held.delay) awaiting.push(mate);
      else readPrompt(mate);
    });
    return { ...pair, awaiting, held };
  }

  const jobEnded = (supervisor: CrewSupervisor, ownerId: string) =>
    supervisor.watch.deliverJobEnd({
      jobId: `count-${ownerId}`,
      ownerId,
      command: "pnpm count",
      exitCode: 0,
      durationMs: 90_000,
      tail: "counted",
    });

  // A start delivers its background commands' ends beside recovery, which opens every lane at once.
  it("names a task whose lane a job's end started before recovery reached it, only once read", async () => {
    for (const otherReads of [true, false]) {
      const { login, other, otherId, harness, awaiting, held } = await lanes();
      const { taskId } = harness;
      held.delay = true;
      login.clear();
      const fresh = restartOnLogin(harness, login, hostClock);
      fresh.createCrewmate.mockResolvedValueOnce(harness.crewmate).mockResolvedValueOnce(other);
      const deliver = fresh.supervisor.watch.holdJobDeliveries();
      for (const ownerId of [taskId, otherId]) jobEnded(fresh.supervisor, ownerId);
      deliver();
      fresh.supervisor.reconcileCutOffs();
      await vi.waitFor(() => expect(awaiting).toHaveLength(2));

      if (otherReads) {
        readPrompt(other);
        await endTurn(other, otherId, "Counted.");
      } else {
        other.finishPrompt();
        await settle();
      }
      expect(backWakes(fresh.ops)).toEqual([]);
      readPrompt(harness.crewmate);
      await settle();
      expect(backWakes(fresh.ops)).toEqual([expect.stringContaining(taskId)]);
      expect(backWakes(fresh.ops)[0]?.includes(otherId)).toBe(otherReads);
    }
  });

  it.each(["priority-only", "unread", "not yet read"])(
    "still names a task whose job's end was read when a later turn is %s",
    async (later) => {
      const { login, other, otherId, harness } = await lanes();
      const { supervisor, crewmate, taskId, tasks, ops } = harness;
      await supervisor.steer.steerCrewmate(taskId, "Run the smoke check.", "captain");
      leaveNextPromptUnread(crewmate);
      login.clear();
      supervisor.reconcileCutOffs();
      await settle();

      const prompts = other.promptCalls.length;
      jobEnded(supervisor, otherId);
      await settle();
      await endTurn(other, otherId, "Counted.");
      if (later !== "priority-only") {
        leaveNextPromptUnread(other);
        await supervisor.steer.steerCrewmate(otherId, "Run the other check.", "captain");
        await settle();
        if (later === "unread") other.finishPrompt();
      } else {
        tasks.updateFields(otherId, { priority: 0 }, "firstmate");
        expect(supervisor.notePriority(otherId, 2)).toBe(true);
        await supervisor.watch.sweepTaskLane(otherId, clock.now);
      }
      await settle();
      expect(other.promptCalls.slice(prompts)).toHaveLength(2);
      expect(backWakes(ops)).toEqual([]);

      readPrompt(crewmate);
      await settle();
      expect(backWakes(ops)).toEqual([expect.stringContaining(taskId)]);
      expect(backWakes(ops)[0]).toContain(otherId);
    },
  );

  it("a newer outage's end restarts its tasks while an older recovery waits only to send its notice", async () => {
    const { login, other, otherId, harness } = await lanes();
    const { supervisor, crewmate, taskId, ops } = harness;
    leaveNextPromptUnread(crewmate);
    login.clear();
    supervisor.reconcileCutOffs();
    jobEnded(supervisor, taskId);
    await settle();
    expect(crewmate.promptCalls.at(-1)).toContain("counted");
    expect(backWakes(ops)).toEqual([]);

    clock.now += minutes(1);
    login.extras.noteCutOff(CLAUDE_ACCOUNT, { class: "signed_out" });
    supervisor.reconcileCutOffs();
    await supervisor.steer.steerCrewmate(otherId, "Run the other check.", "captain");
    const prompts = other.promptCalls.length;
    login.clear();
    supervisor.reconcileCutOffs();
    await settle();
    expect(other.promptCalls.slice(prompts)).toEqual(["Run the other check."]);
    expect(backWakes(ops)).toEqual([expect.stringContaining(otherId)]);

    readPrompt(crewmate);
    await settle();
    supervisor.reconcileCutOffs();
    await settle();
    expect(backWakes(ops)).toHaveLength(1);
  });

  it("a pause while an older recovery waits only to send its notice is told, and its end restarts its tasks", async () => {
    const { login, other, otherId, harness } = await lanes();
    const { supervisor, crewmate, taskId, ops } = harness;
    leaveNextPromptUnread(crewmate);
    login.clear();
    supervisor.reconcileCutOffs();
    jobEnded(supervisor, taskId);
    await settle();
    expect(backWakes(ops)).toEqual([]);

    clock.now += minutes(1);
    const told = ops.length;
    login.extras.serveability.stop = () => ({ class: "paused" });
    supervisor.reconcileCutOffs();
    await settle();
    expect(ops.slice(told)).toEqual([expect.stringContaining("paused the Claude account")]);
    await supervisor.steer.steerCrewmate(otherId, "Run the other check.", "captain");
    const prompts = other.promptCalls.length;
    delete login.extras.serveability.stop;
    supervisor.reconcileCutOffs();
    await settle();
    expect(other.promptCalls.slice(prompts)).toEqual(["Run the other check."]);
    expect(backWakes(ops)).toEqual([expect.stringContaining(otherId)]);
  });

  it.each([false, true])(
    "an unread turn another delivery starts holds the next lane back only with pictures (%s)",
    async (pictures) => {
      const { login, other, otherId, harness, awaiting, held } = await lanes();
      const { taskId, supervisor, crewmate, ops } = harness;
      await supervisor.steer.steerCrewmate(otherId, "Run the other check.", "captain");
      const images = [solidPng(100, 160, 200)];
      const refs = attachments.keepImages(taskId, images);
      const prompts = other.promptCalls.length;
      held.delay = true;
      login.clear();
      supervisor.reconcileCutOffs();
      if (pictures)
        void supervisor.steer.steerCrewmate(taskId, "Use the color sample.", "captain", {
          images,
          attachments: refs,
        });
      else jobEnded(supervisor, taskId);
      await settle();
      expect(crewmate.promptCalls.at(-1)).toContain(pictures ? "color sample" : "counted");
      expect(crewmate.promptImageCalls.at(-1) ?? []).toHaveLength(pictures ? 1 : 0);
      expect(other.promptCalls.slice(prompts)).toHaveLength(pictures ? 0 : 1);

      readPrompt(crewmate);
      await settle();
      expect(other.promptCalls.slice(prompts)).toEqual(["Run the other check."]);
      expect(backWakes(ops)).toEqual([]);
      expect(awaiting).toHaveLength(2);
      readPrompt(other);
      await settle();
      expect(backWakes(ops)).toEqual([expect.stringContaining(taskId)]);
      expect(backWakes(ops)[0]).toContain(otherId);
    },
  );
});
