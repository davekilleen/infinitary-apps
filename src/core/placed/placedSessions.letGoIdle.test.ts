import { PROTOCOL_VERSION } from "@shared/ipc";
import { workOrders } from "@shared/work";
import { expect, it } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import { freshDatabase } from "../../../tests/helpers/database";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import { appPathsFor } from "../paths";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { PlacedSessions } from "./placedSessions";
import { WorkDevices } from "./workDevices";

const THERE = "work-computer";
const TASK = "t-checkout-review";
const older = CONTRACT_CHANGES.names.filter((name) => name !== "idle-let-go");

/** The home after a restart: it knows the task's conversation only by that computer's roster. */
async function restartedHome(computer: {
  open: boolean;
  letGo?: boolean;
  changes?: readonly string[];
  inReach?: boolean;
}) {
  const db = freshDatabase();
  const tasks = new TaskService({ db, now: () => Date.now() });
  seedTask(tasks, {
    id: TASK,
    title: "Review the checkout flow",
    status: "running",
    deviceId: THERE,
  });
  const detaches: unknown[] = [];
  let contact: (heard: { deviceId: string; contact: "in-reach" }) => void = () => {};
  const devices = new WorkDevices();
  devices.attach({
    ask: async (_deviceId, channel, args) => {
      if (channel === "inf:session:roster")
        return workOrders["inf:session:roster"].response.parse({
          tasksDir: "/there/tasks",
          tasks: [{ task: TASK, open: computer.open, closed: false, seq: 0, accountId: "max" }],
        });
      if (channel === "inf:session:detach") {
        detaches.push(...workOrders["inf:session:detach"].request.parse(args));
        return { ok: true, letGo: computer.letGo };
      }
      return new Promise(() => {});
    },
    onWorkDevice: (listener) => {
      contact = listener;
      return () => {};
    },
    onViewDevice: () => () => {},
    onWorkVersion: (heard) => {
      heard(THERE, {
        contract: PROTOCOL_VERSION,
        takesWork: true,
        changes: [...(computer.changes ?? CONTRACT_CHANGES.names)],
      } as Parameters<typeof heard>[1]);
      return () => {};
    },
  });
  const selectors = computerSelectors(() => null);
  const placed = new PlacedSessions({
    selectors: () => selectors,
    tasks,
    paths: appPathsFor("/nowhere/infinitary-let-go-idle"),
    devices,
    profiles: { pi: PI_CONTROL_PROFILE },
    deviceName: () => "Work computer",
    projectName: () => undefined,
    broadcastEvent: () => {},
    now: () => Date.now(),
    log: () => {},
  });
  if (computer.inReach !== false) {
    contact({ deviceId: THERE, contact: "in-reach" });
    await expect.poll(() => placed.accountOf(THERE, TASK)).toBe(`max@${THERE}`);
  }
  const answer = await placed.letGoIdle(THERE, TASK);
  db.close();
  return { answer, detaches };
}

// Issue #1552: before a move nobody asked for replaces a conversation, the computer holding it says
// whether anything of it still runs, though the home has not taken that conversation up.
it("asks that computer about a conversation it has not taken up, and takes its answer", async () => {
  for (const letGo of [false, true]) {
    const { answer, detaches } = await restartedHome({ open: true, letGo });
    expect(answer).toBe(letGo);
    expect(detaches).toEqual([
      { orderId: expect.stringMatching(/^detach:/), task: TASK, idle: true },
    ]);
  }
});

it("never asks a computer without the idle order, and counts only a closed conversation as gone", async () => {
  expect(await restartedHome({ open: true, changes: older })).toEqual({
    answer: false,
    detaches: [],
  });
  expect(await restartedHome({ open: false, changes: older })).toEqual({
    answer: true,
    detaches: [],
  });
});

it("counts nothing as gone while that computer is out of reach", async () => {
  expect(await restartedHome({ open: false, letGo: true, inReach: false })).toEqual({
    answer: false,
    detaches: [],
  });
});
