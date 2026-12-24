import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { bubbleWords, mateBubble, yourBubble } from "./lastTurn";
import { type LaunchedApp, launchApp } from "./launch";
import { promptInput } from "./prompt";
import { DELAYED_ASK, HELD_TURN_ASK, heldTurn } from "./scenarios/heldTurn";
import { shownEntry } from "./stack";

let launched: LaunchedApp;

test.afterEach(async () => {
  await launched?.close();
});

/** A line's words around its time, which the run's clock sets. */
const around = (words: (at: { time: string }) => string) => {
  const [before = "", after = ""] = words({ time: "|" }).split("|");
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${literal(before)}\\d{1,2}:\\d{2}.*${literal(after)}$`);
};

// The intent: when the running turn delays a message, its own line says
// what it waits behind, then when the first mate took it up, with no card.
test("a message sent mid-turn says what it waits behind, then when it was taken up", async () => {
  launched = await launchApp({ withMockProvider: true, scenarios: [heldTurn] });
  const { page } = launched;
  const input = promptInput(page);
  const say = async (text: string) => {
    await expect(input).toBeEnabled({ timeout: 30_000 });
    await input.click();
    await input.fill(text);
    await input.press("Enter");
    await expect(bubbleWords(yourBubble(page))).toHaveText(text);
  };
  const line = bubbleWords(mateBubble(page));
  const picture = (name: string) => page.screenshot({ path: test.info().outputPath(name) });

  await say(HELD_TURN_ASK);
  await expect(line).toHaveText(m.shellLastTurnWorking());
  await say(DELAYED_ASK);
  await expect(line).toHaveText(around(m.shellLastTurnWaitingMessage));
  await picture("waiting.png");
  await expect(line).toHaveText(around(m.shellLastTurnTakenUp), { timeout: 30_000 });
  await picture("taken-up.png");
  await expect(mateBubble(page)).toHaveAttribute("data-state", "reply", { timeout: 30_000 });
  await expect(shownEntry(page)).toHaveCount(0);
});
