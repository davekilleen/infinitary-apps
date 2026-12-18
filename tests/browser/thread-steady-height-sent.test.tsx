import type { Card, CardMessage, CardThread } from "@shared/cards";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { inShown, stageAtRest } from "./stack";
import { openWindow } from "./window";

/**
 * A card never shrinks while a reply that wrapped onto several lines leaves
 * its field (outside issue #1055, measured by INF-12548): the field emptied
 * as the reply left, and the sent line painted in the thread only once the
 * core had kept it, so for a frame or two the card dropped by the lines the
 * field gave back and then grew again.
 */

const TITLE = "Ship the launch checklist as one page";
// Long enough to wrap onto three lines in the thread's field at this size.
const REPLY =
  "can the owners sit beside each step, and can the checklist say who keeps the dates current once it ships, so nobody has to ask?";

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

test("a card keeps its height every frame while a wrapped reply leaves its field, until the sent line paints", async () => {
  const home = await seededHome({ title: TITLE });
  const bridge = fakeBridge(home);
  bridge.answer("inf:cards:seen-update", { ok: true });
  const [card] = home["inf:cards:list"] as Card[];
  if (!card) throw new Error("The seeded home lists no crewmate card");
  const seeded = home["inf:cards:thread"];
  const messages: CardMessage[] = [
    ...((typeof seeded === "function" ? await seeded(card.id) : seeded) as CardThread).messages,
  ];
  // The core keeps the reply and answers with the thread holding it. The
  // desktop app's answer took about 26 ms, two frames, in INF-12548's run.
  bridge.answer("inf:cards:reply", async (_cardId, reply) => {
    messages.push({
      id: Math.max(0, ...messages.map((message) => message.id)) + 1,
      cardId: card.id,
      who: "captain",
      text: typeof reply === "string" ? reply : (reply.text ?? ""),
      at: Date.now(),
    });
    await frame();
    await frame();
    return { cardId: card.id, messages: [...messages] };
  });
  await page.viewport(1280, 800);
  await openWindow(bridge);
  await expect.element(page.getByRole("region", { name: TITLE, exact: true })).toBeVisible();
  await stageAtRest();

  const surface = () => inShown("[data-card-surface]").getBoundingClientRect().height;
  const replyRow = () => inShown("[data-card-reply]").getBoundingClientRect().height;
  const sent = () =>
    inShown("[data-card-thread] [data-thread-messages]").querySelectorAll(
      '[data-thread-message="captain"]',
    ).length;
  const emptyRow = replyRow();
  const sentBefore = sent();

  const field = inShown("[data-card-reply] textarea");
  await userEvent.click(field);
  await userEvent.fill(field, REPLY);
  await stageAtRest();
  // The reply wrapped: the field grew, and with it the card.
  expect(replyRow()).toBeGreaterThan(emptyRow + 0.5);
  const pressed = surface();

  // Every frame from the press until the sent line has painted.
  const frames: { height: number; painted: boolean }[] = [];
  let sampling = true;
  const sample = () => {
    if (!sampling) return;
    frames.push({ height: surface(), painted: sent() > sentBefore });
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  await userEvent.click(page.getByRole("button", { name: "Chat", exact: true }));
  await expect.poll(() => sent()).toBe(sentBefore + 1);
  await stageAtRest();
  sampling = false;

  const waiting = frames.filter((reading) => !reading.painted);
  expect(waiting.length, "frames drawn before the sent line painted").toBeGreaterThan(0);
  const shrank = waiting.filter((reading) => reading.height < pressed - 0.5);
  expect(shrank, JSON.stringify({ pressed, frames })).toEqual([]);
  // Once the line is in the thread the field is back to its empty height.
  expect(Math.abs(replyRow() - emptyRow)).toBeLessThan(0.5);
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
