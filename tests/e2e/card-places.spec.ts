import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { cardPlaceWords } from "@shared/cardPlace";
import { INBOX_WORDS } from "@shared/integrations";
import { decode } from "@toon-format/toon";
import { INFINITARY_COMMAND } from "../../src/core/integrations";
import { runCardIdOf } from "../../src/core/orchestrator/runCards";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import { scratchDir } from "../helpers/scratchDirs";
import { leaveSettings } from "./handoverCards";
import { type LaunchedApp, launchApp } from "./launch";
import { settingsSection } from "./settings";
import { cardLeave, showCard, shownCard } from "./stack";
import { focusOn, pressKey, runFromSearch } from "./windowKeys";

/**
 * The captain's ask: "We need to be very clear about which cards are
 * actually visible by the user versus like it's put aside, waiting." On the
 * night it came up, the captain put aside an automation's card whose one row
 * was another task's question, and the row read as if it stood on their
 * stack. Here the captain's command reads that row with the run card put
 * aside and again once it is back.
 * - Data: one automation run's crew task with one question, which the rule's
 *   card draws as its row, seeded before launch.
 * - Completion signal: `card list` and `card show` through the linked
 *   command, against the running app, name the row's place each time.
 * - Platform prerequisites: `/bin/sh`, which the command's line runs in.
 * - Shared resources: none; the command's link goes into a scratch folder
 *   through `INFINITARY_INBOX_LINK_DIR`.
 */

const RULE = "r-weekly-reach";
const RUN_CARD = runCardIdOf(RULE);
const ROW = "card-export-send";
/** The row's place words while its automation card is in `holderPlace`. */
const rowWords = (holderPlace: "aside" | "on_stack") =>
  cardPlaceWords(
    { place: "inside", holder: RUN_CARD, holderPlace: { place: holderPlace } },
    String,
  );

const PLAIN = "card-plain-note";
const WAITING = "card-reply-waits";

/**
 * The row's task and card; with `more`, a question of another task on the
 * stack, and one waiting for its author to answer the captain's reply.
 */
function fixture(more = false): string {
  const userDataDir = scratchDir("infinitary-card-places-");
  const db = openDatabase(userDataDir);
  const tasks = new TaskService({ db, strict: true });
  const worktreeDir = join(userDataDir, "worktrees", "export");
  mkdirSync(worktreeDir, { recursive: true });
  seedTask(tasks, {
    id: "export",
    title: "Send the weekly reach export",
    status: "idle",
    worktreeDir,
    shape: { kind: "implement", internal_step: true },
  });
  tasks.capture.saveOrigin(
    "export",
    { kind: "automation", ruleId: RULE, name: "Weekly reach export", run: 7 },
    true,
  );
  new CardStore(db).upsert({
    id: ROW,
    taskId: "export",
    author: "crewmate",
    title: "Send this week's reach export?",
    meta: "crewmate",
    body: "<p>The export is drafted for 14 subscribers.</p>",
    priority: 30,
    actions: [
      { id: "send", label: "Send it", default: true },
      { id: "hold", label: "Hold it" },
    ],
    status: "ready",
    createdAt: Date.now(),
  });
  if (more) {
    seedTask(tasks, { id: "notes", title: "Write the release note", status: "idle" });
    seedTask(tasks, { id: "reply", title: "Answer the pricing question", status: "idle" });
    const store = new CardStore(db);
    store.upsert({
      id: PLAIN,
      taskId: "notes",
      author: "crewmate",
      title: "Which release note title?",
      meta: "crewmate",
      body: "<p>Two titles are drafted.</p>",
      priority: 30,
      actions: [
        { id: "short", label: "The short one", default: true },
        { id: "long", label: "The long one" },
      ],
      status: "ready",
      createdAt: Date.now() + 1,
    });
    store.upsert({
      id: WAITING,
      taskId: "reply",
      author: "crewmate",
      title: "Is the pricing page right?",
      meta: "crewmate",
      body: "<p>The page lists three plans.</p>",
      priority: 30,
      actions: [{ id: "yes", label: "It is right", default: true }],
      status: "ready",
      awaiting: "answer",
      createdAt: Date.now() + 2,
    });
  }
  db.close();
  return userDataDir;
}

/** A line run by `sh` as a person's own script runs it. */
function sh(line: string): Promise<string> {
  return new Promise((done) => {
    execFile(
      "/bin/sh",
      ["-c", line],
      { env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      (_error, stdout) => done(stdout),
    );
  });
}

/** Turn the command on and link it, then read its answers as a person's own script does. */
async function linkedCommand(app: LaunchedApp["app"], page: LaunchedApp["page"], linkDir: string) {
  // The command answers once the captain turns it on and links it (docs/integrations.md).
  await runFromSearch(app, page, "settings.integrations");
  const tab = settingsSection(page, "integrations");
  const section = tab.locator("[data-inbox-section]");
  const toggle = section.getByRole("switch", { name: INBOX_WORDS.toggle });
  await focusOn(toggle);
  await pressKey(toggle, "Space");
  const door = tab.locator("[data-inbox-door]");
  const link = door.getByRole("button", { name: INBOX_WORDS.link });
  await focusOn(link);
  await pressKey(link, "Enter");
  await expect(door.locator('[data-inbox-link="linked"]')).toContainText(
    INBOX_WORDS.linked(join(linkDir, INFINITARY_COMMAND)),
  );
  const line = (await door.locator("[data-inbox-line]").textContent()) ?? "";
  await leaveSettings(page);
  const read = async (words: string) =>
    decode((await sh(`${line} ${words}`)).split("\nhelp")[0] ?? "") as Record<string, unknown>;
  const listed = async () =>
    ((await read("card list --limit 50")).cards as { id: string; place: string }[] | undefined) ??
    [];
  return { read, listed, line };
}

let launched: LaunchedApp | undefined;
test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
});

test("the command says a row of an automation card put aside is inside it, aside, and on the stack once it is back", async () => {
  const linkDir = scratchDir("infinitary-card-places-link-");
  launched = await launchApp({
    userDataDir: fixture(),
    withMockProvider: true,
    env: { INFINITARY_INBOX_LINK_DIR: linkDir },
  });
  const { app, page } = launched;
  const { read, listed, line } = await linkedCommand(app, page, linkDir);

  const runCard = (await page.evaluate(() => window.infinitary.cards.list())).find(
    (card) => card.id === RUN_CARD,
  );
  if (!runCard) throw new Error("the automation drew no card for its run");
  await showCard(page, runCard.title);
  await cardLeave(page).click();
  await expect(shownCard(page, runCard.title)).toBeHidden();

  await expect
    .poll(async () => (await listed()).map((row) => [row.id, row.place]))
    .toEqual([
      [RUN_CARD, "aside"],
      [ROW, `inside ${RUN_CARD} (aside)`],
    ]);
  expect(((await read("card list --place on_stack")).cards as unknown[] | undefined) ?? []).toEqual(
    [],
  );
  const asideRow = await read(`card show ${ROW}`);
  expect(asideRow.place).toBe(rowWords("aside"));
  // The row is answered on its automation card, so a press naming the row points there.
  expect(await sh(`${line} card act ${ROW} send`)).toContain(`card show ${RUN_CARD}`);

  await page.evaluate((id) => window.infinitary.cards.minimize(id, false), RUN_CARD);
  await showCard(page, runCard.title);
  await expect
    .poll(async () => (await listed()).map((row) => [row.id, row.place]))
    .toEqual([
      [RUN_CARD, "on_stack"],
      [ROW, `inside ${RUN_CARD} (on_stack)`],
    ]);
  const backRow = await read(`card show ${ROW}`);
  expect(backRow.place).toBe(rowWords("on_stack"));
});

/**
 * INF-15559's plan, part 2: "we need to be able to move the cards either
 * from put aside to in front of the user or the other way." The command
 * moves cards with the requests the window's minus and its show send, and
 * says where each landed; a move naming a row moves its automation card,
 * from the command and from the minus's own request alike.
 * - Data: the row's automation run, a question of another task on the
 *   stack and a card waiting for its author to answer the captain's reply,
 *   seeded before launch.
 * - Completion signal: the shown card in the window, and each move's answer.
 * - Platform prerequisites and shared resources: as the test above.
 */
test("the command puts a row's automation card aside, brings cards forward, and leaves a waiting card waiting", async () => {
  const linkDir = scratchDir("infinitary-card-moves-link-");
  launched = await launchApp({
    userDataDir: fixture(true),
    withMockProvider: true,
    env: { INFINITARY_INBOX_LINK_DIR: linkDir },
  });
  const { app, page } = launched;
  const { read, listed } = await linkedCommand(app, page, linkDir);
  const titleOf = async (id: string) => {
    const card = (await page.evaluate(() => window.infinitary.cards.list())).find(
      (one) => one.id === id,
    );
    if (!card) throw new Error(`no open card ${id}`);
    return card.title;
  };
  const runTitle = await titleOf(RUN_CARD);
  const plainTitle = await titleOf(PLAIN);
  await showCard(page, runTitle);

  // Put aside on the row moves the automation card drawing it.
  const aside = await read(`card aside ${ROW}`);
  expect(aside).toMatchObject({ card: ROW, moved: RUN_CARD, place: rowWords("aside") });
  await expect(shownCard(page, plainTitle)).toBeVisible();
  expect((await listed()).map((row) => [row.id, row.place])).toEqual(
    expect.arrayContaining([
      [RUN_CARD, "aside"],
      [ROW, `inside ${RUN_CARD} (aside)`],
    ]),
  );

  // Bring forward on the row brings the automation card back, to the front.
  const forward = await read(`card forward ${ROW}`);
  expect(forward).toMatchObject({ card: ROW, moved: RUN_CARD, place: rowWords("on_stack") });
  await expect(shownCard(page, runTitle)).toBeVisible();
  // A card already on the stack behind the front comes to the front.
  expect(await read(`card forward ${PLAIN}`)).toMatchObject({ card: PLAIN, moved: PLAIN });
  await expect(shownCard(page, plainTitle)).toBeVisible();

  // The minus's own request naming the row, as a phone or a call sends it.
  await page.evaluate((id) => window.infinitary.cards.minimize(id, true), ROW);
  await expect
    .poll(async () => (await listed()).filter((row) => row.id === RUN_CARD).map((row) => row.place))
    .toEqual(["aside"]);
  await read(`card aside ${PLAIN}`);
  const back = await read("card forward --all");
  expect(back.brought).toEqual(
    expect.arrayContaining([
      { id: RUN_CARD, place: "on_stack" },
      { id: PLAIN, place: "on_stack" },
    ]),
  );
  expect((await read("card list --place aside")).cards ?? []).toEqual([]);

  // A card waiting for its author's answer keeps waiting: neither move moves
  // it, and it arrives on the stack, since its author's answer clears a put aside.
  const waitWords = cardPlaceWords({ place: "waiting", wait: { for: "answer" } }, String);
  expect(await read(`card aside ${WAITING}`)).toEqual({
    card: WAITING,
    moved: "nothing",
    place: waitWords,
    arrives: "on_stack",
  });
  expect(await read(`card forward ${WAITING}`)).toEqual({
    card: WAITING,
    moved: "nothing",
    place: waitWords,
    arrives: "on_stack",
  });
});
