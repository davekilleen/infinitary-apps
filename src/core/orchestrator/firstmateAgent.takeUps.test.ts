import { type FmEvent, fmEventSchema } from "@shared/events";
import { describe, expect, it, vi } from "vitest";
import {
  fakeClockEachTest,
  notifyProse,
  setup,
  tick,
} from "../../../tests/helpers/firstmateHarness";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeClockEachTest();

/**
 * The intent these tests hold: when the running turn delays a
 * captain's message, the window hears at once what it waits behind, and
 * hears when the first mate takes it up (docs/composer.md "The last turn").
 */
describe("FirstmateAgent take-ups", () => {
  type Fixture = ReturnType<typeof setup>;
  const takeUps = (f: Fixture) =>
    f.events.flatMap((event: FmEvent) =>
      event.type === "firstmate_take_up" ? [{ askId: event.askId, ...event.takeUp }] : [],
    );
  const latest = (f: Fixture) => f.tasks.capture.latestAskId() ?? "";
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
  const close = (f: Fixture) => {
    f.agent.dispose();
    f.db.close();
  };

  it("says a message waits behind the earlier one as it is sent, and when it is read minutes later", async () => {
    const f = setup({ silent: true });
    f.session.holdSteers();
    const began = Date.now();
    await f.agent.converse("How is the build going?");
    await minutes(7);
    await f.agent.converse("And the docs?");
    const waiting = { state: "waiting", behind: "message", since: began };
    expect(takeUps(f)).toEqual([{ askId: latest(f), ...waiting }]);
    // A window that opens during the wait reads the same.
    expect(f.agent.lastTurn()).toMatchObject({ you: "And the docs?", takeUp: waiting });

    await minutes(5);
    const read = Date.now();
    f.session.readSteers();
    expect(takeUps(f).slice(1)).toEqual([{ askId: latest(f), state: "taken", at: read }]);
    expect(f.agent.lastTurn()?.takeUp).toEqual({ state: "taken", at: read });
    for (const event of f.events)
      if (event.type === "firstmate_take_up") expect(fmEventSchema.parse(event)).toEqual(event);

    f.session.emitTurnEnd("The docs are done.");
    f.session.resolveNextPrompt();
    await tick();
    expect(f.agent.lastTurn()?.takeUp).toBeUndefined();
    close(f);
  });

  it("says a message waits behind crew updates when a crew report's turn runs", async () => {
    const f = setup({
      silent: true,
      seedTasks: [{ id: "t1", title: "Add pagination", status: "idle" }],
    });
    f.session.holdSteers();
    notifyProse(
      f.db,
      f.agent,
      "[fm-op] crewmate 1 reported on task t1: done.",
      "crewmate-report",
      "t1",
    );
    await tick();
    expect(f.agent.isBusy()).toBe(true);
    await f.agent.converse("Is pagination done?");
    expect(takeUps(f)).toMatchObject([{ state: "waiting", behind: "updates" }]);
    close(f);
  });

  it("says nothing of a message no turn delayed", async () => {
    const f = setup({ silent: true });
    await f.agent.converse("How is the build going?");
    expect(f.agent.isBusy()).toBe(true);
    expect(takeUps(f)).toEqual([]);
    expect(f.agent.lastTurn()?.takeUp).toBeUndefined();
    close(f);
  });

  it("keeps saying a message waits through the turn that checks the earlier answer, until the turn that reads it", async () => {
    const f = setup({ silent: true });
    f.session.holdSteers();
    await f.agent.converse("How is the build going?");
    await f.agent.converse("And the docs?");
    const askId = latest(f);
    // Only words answered the first message, so its one retry runs next, alone.
    f.session.emitTurnEnd("The build is green.");
    f.session.resolveNextPrompt();
    await vi.waitFor(() => expect(f.session.prompts).toHaveLength(2));
    expect(takeUps(f)).toMatchObject([
      { askId, state: "waiting", behind: "message" },
      { askId, state: "waiting", behind: "message" },
    ]);
    f.session.emitTurnEnd("The build is green.");
    f.session.resolveNextPrompt();
    await vi.waitFor(() => expect(f.session.prompts).toHaveLength(3));
    expect(takeUps(f).slice(2)).toMatchObject([{ askId, state: "taken" }]);
    close(f);
  });

  it("stops saying a message waits once the captain takes it back", async () => {
    const f = setup({ silent: true });
    f.session.holdSteers();
    await f.agent.converse("How is the build going?");
    await f.agent.converse("And the docs?");
    f.agent.takeBack(latest(f));
    f.session.emitTurnEnd("The build is green.");
    f.session.resolveNextPrompt();
    await tick();
    expect(f.agent.lastTurn()?.takeUp).toBeUndefined();
    close(f);
  });
});
