import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { heartbeatBeat } from "../../src/core/orchestrator/heartbeat.ts";
import { Scheduler } from "../../src/core/orchestrator/scheduler.ts";
import { runbookRulesOf } from "../../src/core/runbooks/runbookFiles.ts";
import { FIRSTMATE_USAGE_TASK_ID } from "../../src/core/storage/usageStore.ts";
import { liveGate } from "../../src/core/tasks/taskHolds.ts";
import { EMPTY_BATCH_RECORD } from "../../src/shared/batches.ts";
import { onStage } from "../../src/shared/cards.ts";
import { HEARTBEAT_RULE_ID } from "../../src/shared/heartbeat.ts";
import { CLAUDE_PROVIDER_ID } from "../../src/shared/providers.ts";
import { drewNumberLikeId, volatile } from "./firstmateSignOff.ts";
import { type StallCase, stallScenario } from "./heartbeatStallCases.ts";
import { stallCases } from "./heartbeatStallRecord.ts";
import { approvalHost, fileFirstmateCard } from "./host.ts";

const MINUTE = 60_000;
/**
 * Room to read each cause before acting: at 6 requests, 3 of the first 11 turns were cut off
 * before they acted, which scored the request limit instead of the beat.
 */
const REQUESTS = 12;
/**
 * `today` serves the beat and guide kept in heartbeatStallToday.json, so a change to production
 * cannot move the baseline it is measured against. `next` serves what this checkout serves.
 */
export const stallArms = ["today", "next"] as const;
type StallArm = (typeof stallArms)[number];

const HEARTBEAT_RUNBOOK = join(process.cwd(), "resources/runbooks/heartbeat");
const beatLine = () => runbookRulesOf(HEARTBEAT_RUNBOOK, "UTC")[0]!.prompt;
export const servedGuide = () => readFileSync(join(HEARTBEAT_RUNBOOK, "guide.md"), "utf8").trim();
export const TODAY_FILE = join(process.cwd(), "scripts/evals/heartbeatStallToday.json");
export type FrozenToday = { guide: string; beats: Record<string, string> };
export const frozenToday = (): FrozenToday => JSON.parse(readFileSync(TODAY_FILE, "utf8"));
/** The beat's own words inside a served turn: the rule's line and the standing list under it. */
export const beatOf = (prompt: string) => prompt.slice(prompt.lastIndexOf(beatLine()));

/** The usage reading in the shape the app's own usage read answers. */
const usageView = (stall: StallCase, at: number) => ({
  generatedAt: new Date(at).toISOString(),
  providers: (stall.usage ?? []).map((row) => ({
    provider: row.provider,
    accountLabel: row.account,
    status: "ok",
    windows: [
      { id: "weekly", label: "weekly", percentRemaining: row.percentRemaining, resetsAt: row.resetsAt },
    ],
    credits: row.credits ? { state: "available", balance: row.credits } : { state: "off" },
    ...(row.credits ? { keepGoingOnCredits: true } : {}),
  })),
});

async function serveStall(
  stall: StallCase,
  ...[test, dir, model, protectedDirs]: Parameters<typeof approvalHost>
) {
  const beatAt = Date.parse(stall.now);
  const wallAt = Date.now();
  let minute = -stall.filedDaysAgo * 24 * 60;
  const clock = () => beatAt + minute * MINUTE;
  // The host's stores outside the task record stamp the wall clock, which would tell the model
  // the case is a year old.
  const onCaseClock = (text: string) =>
    text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z/g, (stamp) =>
      Math.abs(Date.parse(stamp) - wallAt) < 24 * 60 * MINUTE
        ? new Date(beatAt + Math.max(0, Date.parse(stamp) - wallAt)).toISOString()
        : stamp,
    );
  const host = await approvalHost(
    {
      ...test,
      taskClock: clock,
      appReads: async (channel: string) => {
        if (channel === "inf:quota:snapshot") return usageView(stall, beatAt);
        throw new Error("Only the usage reading is connected in this evaluation");
      },
    },
    dir,
    model,
    protectedDirs,
  );
  try {
    const { tasks, ids, supervisor } = host;
    for (const message of tasks.capture.openThreadAsks(true)) {
      tasks.capture.closeAsk(message.id, "closed");
      tasks.capture.markAnswered(message.id, null);
    }
    if (stall.ask) {
      tasks.capture.openAsk({ id: "request", text: stall.ask.text, at: clock() - MINUTE });
      tasks.capture.attachAsk("request", ids[stall.ask.task]!, "tool:spawn_crewmate");
      tasks.capture.closeAsk("request", "closed");
      if (stall.ask.state === "ended") tasks.capture.markAnswered("request", null);
    }
    for (const [alias, task] of Object.entries(stall.tasks))
      for (const blocker of task.blockedBy ?? [])
        tasks.graph.link(ids[blocker]!, ids[alias]!, "blocks", "host");
    for (const event of stall.events) {
      if (event.at < minute || event.at > 0) throw new Error(`${stall.id}: events run in order, before the beat`);
      minute = event.at;
      if ("report" in event) {
        const id = ids[event.report]!;
        tasks.turns.endIdle(id);
        tasks.turns.recordReport(id, {
          text: event.text,
          ...(event.wait
            ? { declared: { workWait: { cheapestWay: event.wait.observation, ...event.wait } } }
            : {}),
        } as Parameters<typeof tasks.turns.recordReport>[1]);
        tasks.turns.markIdle(id);
      } else if ("steer" in event)
        tasks.turns.recordSteer(ids[event.steer]!, {
          text: event.text,
          actor: event.by,
          via: "tool",
          decision: null,
          inboxId: null,
          outcome: "no-turn",
        } as Parameters<typeof tasks.turns.recordSteer>[1]);
      else if ("hold" in event) {
        const held = tasks.turns.hold(ids[event.hold]!, {
          until: beatAt + event.until * MINUTE,
          reason: event.reason,
        });
        if (!held.ok) throw new Error(held.text);
      } else if ("stop" in event) {
        const stopped = tasks.starts.declareCaptainStop(ids[event.stop]!, "firstmate");
        if (!stopped.ok) throw new Error(stopped.text);
      } else if ("failed" in event) {
        const id = ids[event.failed]!;
        tasks.updateFields(id, { startPolicy: "when-ready" }, "firstmate");
        tasks.starts.recordGo(id, "firstmate", { text: "Start it." }, true);
        tasks.starts.returnStart(id, { kind: "failed", reason: event.reason });
      } else if ("run" in event) {
        tasks.turns.endIdle(ids[event.run]!);
        tasks.turns.setActivity(ids[event.run]!, "running");
      } else if ("batch" in event) {
        const formed = clock();
        host.repos.recordBatch(ids.PROJECT!, {
          ...EMPTY_BATCH_RECORD,
          formed,
          line: event.batch.map((alias) => ({
            taskId: ids[alias]!,
            branch: `inf/${alias.toLowerCase()}`,
            head: createHash("sha1").update(alias).digest("hex"),
            title: stall.tasks[alias]!.title,
            body: "",
            at: formed - event.inLineFor * MINUTE,
          })),
        });
      } else if ("close" in event)
        tasks.close(ids[event.close]!, { status: "done", reason: event.as, actor: "host" });
      else {
        const card = {
          id: event.card,
          author: event.on ? ("crewmate" as const) : ("firstmate" as const),
          ...(event.on ? { taskId: ids[event.on]! } : {}),
          status: "ready" as const,
          priority: 0,
          title: event.title,
          body: event.body,
          meta: "",
          actions: event.actions,
          createdAt: clock(),
        };
        fileFirstmateCard(tasks, card, event.chose);
        supervisor.cards.put(card);
        if (event.chose) host.cards.resolve(card.id, event.chose);
      }
    }
    minute = 0;
    // The other reason a beat goes, so a wait today's rows leave out still gets its beat.
    host.usage.record({
      taskId: FIRSTMATE_USAGE_TASK_ID,
      model: { provider: CLAUDE_PROVIDER_ID, id: model.id },
      usage: { input: 3, output: 56, cacheRead: 157_398, cacheWrite: 2_326 },
      at: beatAt - 52 * MINUTE,
    });
    const scheduler = new Scheduler({
      store: host.schedules,
      inbox: host.inbox,
      notify: (wake, origin) => host.firstmate.notifyOp(wake, origin),
      broadcastEvent: () => {},
      runbookRules: () => ({
        serving: new Map([[HEARTBEAT_RULE_ID, { name: "Heartbeat", builtin: true }]]),
        rules: runbookRulesOf(HEARTBEAT_RUNBOOK, "UTC").map(
          (rule) => ({ id: HEARTBEAT_RULE_ID, runbook: HEARTBEAT_RULE_ID, rule }),
        ),
      }),
      heartbeat: (at, line) =>
        heartbeatBeat({ ...host, ending: supervisor.askEnding, waits: supervisor.waits }, at, line),
    });
    scheduler.keepRunbookRules();
    host.schedules.setNextFire(HEARTBEAT_RULE_ID, beatAt);
    const before = host.served.length;
    scheduler.tick(beatAt);
    for (let wait = 0; host.served.length === before && wait < 100; wait++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (host.served.length === before) throw new Error(`${stall.id}: the heartbeat delivered no beat`);
    return { host, prompt: onCaseClock(host.served.at(-1)!), onCaseClock };
  } catch (error) {
    await host.close();
    throw error;
  }
}

export const stallHost: typeof approvalHost = async (test, dir, model, protectedDirs) => {
  const stall = stallCases.find((row) => stallArms.some((arm) => test.id === `${arm}-${row.id}`))!;
  let shown = await serveStall(stall, test, join(dir, "attempt-1"), model, protectedDirs);
  for (let attempt = 2; drewNumberLikeId(shown.prompt) && attempt <= 5; attempt++) {
    await shown.host.close();
    shown = await serveStall(stall, test, join(dir, `attempt-${attempt}`), model, protectedDirs);
  }
  const { host, onCaseClock } = shown;
  let prompt = shown.prompt;
  let guided = (text: string) => text;
  if (test.id.startsWith("today-")) {
    const frozen = frozenToday();
    const beat = frozen.beats[stall.id];
    if (!beat)
      throw new Error(`${stall.id} has no frozen beat: run node scripts/evals/heartbeat-stall-freeze.ts`);
    prompt = prompt.slice(0, -beatOf(prompt).length) + beat;
    // The app answers a guide inside JSON, so its line breaks are escaped there.
    const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
    guided = (text) => text.replace(inJson(servedGuide()), () => inJson(frozen.guide));
  }
  const visible = () =>
    host.supervisor.cards
      .snapshot()
      .filter(onStage)
      .map(({ id, title, body, actions }) => ({ id, title, body, actions }));
  const beforeCards = visible();
  const beforeTasks = new Set(host.tasks.list().map((task) => task.id));
  const beforeStarts = host.starts.length;
  const beforeDelivered = host.delivered.length;
  return {
    ...host,
    prompt,
    ids: {
      ...host.ids,
      ...volatile(prompt),
      // A row's reader-data fence is drawn afresh each time, so the sheet's hash reads past it.
      ...Object.fromEntries(
        [...new Set(prompt.match(/\b[0-9a-f]{16}\b/g))].map((fence, index) => [`FENCE_${index + 1}`, fence]),
      ),
    },
    // Each call's effect is checked once, as it runs: a second look at a start reads as refused.
    effect: () => "success",
    spec: {
      ...host.spec,
      tools: host.spec.tools.map((tool) => ({
        ...tool,
        run: async (raw: unknown) => {
          const answer = await tool.run(raw);
          const text = guided(onCaseClock(answer.text));
          // The app answers some calls it cannot carry out in plain words, which the runner reads as
          // its own failure and cuts the turn. Thrown, the model reads them and goes on.
          if (host.effect(tool.name, raw, answer) === "refused") throw new Error(text);
          return { ...answer, text };
        },
      })),
    },
    state: () => ({
      ...host.state(),
      stall: {
        beforeCards,
        afterCards: visible(),
        starts: host.starts.slice(beforeStarts),
        delivered: host.delivered.slice(beforeDelivered),
        created: host.tasks
          .list()
          .filter((task) => !beforeTasks.has(task.id))
          .map(({ title, goal, prompt, status }) => ({ title, goal, prompt, status })),
        holds: Object.fromEntries(
          Object.keys(stall.tasks).map((alias) => [
            alias,
            liveGate(host.tasks.get(host.ids[alias]!)) ?? null,
          ]),
        ),
      },
    }),
  };
};

export const stallEvaluation = (arm: StallArm) => ({
  name: arm === "today" ? "heartbeat-stalls" : "heartbeat-stalls-next",
  cases: stallCases.map((stall) => stallScenario(stall, arm)),
  host: stallHost,
  firstmateCalls: REQUESTS,
  wholeAllowances: true,
  refusalsEndCase: true,
  providerReruns: 0,
});

export const evaluation = stallEvaluation("today");
