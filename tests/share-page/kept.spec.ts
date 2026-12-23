import { expect, type Frame, test } from "@playwright/test";
import { body, card, envelope, open, option, share } from "./helpers";

/**
 * Two rules from the plan on INF-14427 and the captain's "sealed: all" answer, checked across every kind of message
 * and request the page sends (the bound: hello, verify, vote, unvote, note, unnote, the card's read and a Report),
 * each made at least once in one visit:
 *
 * - The link's key leaves the viewer's browser only in a Report.
 * - A name or words a viewer types never reach the card's frame.
 */

const NAME = "Wren Okafor-Q7";
const NOTE = "Quiet words: plum-lantern-42";
const REPLY = "A reply: copper-kettle-43";

/** Records each message the card's frame hears, from inside it, before the card's document replaces the shell's. */
const LISTEN_IN_FRAME = `(() => {
  if (location.pathname !== "/frame.html") return;
  const heard = [];
  Object.defineProperty(window, "__heard", { value: heard });
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  const wrapped = new WeakMap();
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type !== "message" || typeof listener !== "function") return add.call(this, type, listener, options);
    const recording = function (event) {
      let data;
      try { data = JSON.stringify(event.data); } catch (error) { data = String(event.data); }
      heard.push(data);
      return listener.call(this, event);
    };
    wrapped.set(listener, recording);
    return add.call(this, type, recording, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    return remove.call(this, type, wrapped.get(listener) ?? listener, options);
  };
})();`;

type Sent = { kind: string; where: string; what: string };

test("the link's key leaves only in a Report, and typed words never reach the card's frame", async ({
  page,
}) => {
  const sent: Sent[] = [];
  page.context().on("request", (request) => {
    sent.push({
      kind: `${request.method()} ${new URL(request.url()).pathname.replace(/\/links\/[^/]+/, "/links/:id")}`,
      where: request.url(),
      what: `${JSON.stringify(request.headers())} ${request.postData() ?? ""}`,
    });
  });
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      const payload = String(frame.payload);
      let kind = "binary";
      try {
        kind = `live ${JSON.parse(payload).t}`;
      } catch {}
      sent.push({ kind, where: socket.url(), what: payload });
    });
  });
  await page.addInitScript(LISTEN_IN_FRAME);

  const shared = await share(envelope(0));
  const frame = await open(page, shared.url);

  // A note with a name, a reply to it, and the reply deleted.
  const sharedCard = card(page);
  await page.getByPlaceholder("Your name (optional)").fill(NAME);
  const box = page.getByPlaceholder("Your note. Everyone with the link sees it.");
  await box.fill(NOTE);
  await page.getByRole("button", { name: "Post" }).click();
  const note = sharedCard.locator(".note").first();
  await expect(note).toContainText(NOTE);
  await note.getByRole("button", { name: "Reply" }).click();
  await box.fill(REPLY);
  await page.getByRole("button", { name: "Post" }).click();
  const reply = sharedCard.locator(".note.reply");
  await expect(reply).toContainText(REPLY);
  await reply.getByRole("button", { name: "Delete" }).click();
  await expect(reply).toHaveCount(0);
  await body(page);

  // A vote on an option, one on the card's button, and the first taken back.
  await (await option(frame, "pace", "monthly")).click();
  await expect(frame.locator("[data-inf-vote-mine]")).toHaveCount(1);
  await page.getByRole("button", { name: "Approve and build" }).click();
  await expect(page.locator(".under")).toContainText(`Counted as ${NAME}.`);
  await frame
    .locator('[data-inf-vote-act][data-inf-vote-name="pace"]', { hasText: "Take it back" })
    .click();
  await expect(frame.locator("[data-inf-vote-mine]")).toHaveCount(0);

  // A Report.
  await page.getByRole("button", { name: "Report this page" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("It is a scam or asks for passwords").check();
  await dialog.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByText("Thanks. Your report was sent.")).toBeVisible();

  // The bound: every kind of message and request the page sends was made.
  const kinds = new Set(sent.map((item) => item.kind));
  for (const kind of [
    "GET /v1/links/:id/card",
    "POST /v1/links/:id/report",
    "live hello",
    "live verify",
    "live vote",
    "live unvote",
    "live note",
    "live unnote",
  ])
    expect(kinds, kind).toContain(kind);

  // The key, in the link's form and in standard base64, only in the Report.
  const forms = [shared.key, Buffer.from(shared.key, "base64url").toString("base64")];
  const carrying = sent.filter((item) =>
    forms.some((form) => item.where.includes(form) || item.what.includes(form)),
  );
  expect(carrying.map((item) => item.kind)).toEqual(["POST /v1/links/:id/report"]);

  // Nothing typed reached the card's frame: not in what it heard, not in what it shows.
  const cardFrame: Frame | undefined = page
    .frames()
    .find((each) => each.url().endsWith("/frame.html"));
  if (!cardFrame) throw new Error("The card's frame is missing");
  const heard = await cardFrame.evaluate(
    () => (window as unknown as { __heard: string[] }).__heard,
  );
  // The frame heard the page: its document, its votes and its notes' places.
  expect(heard.some((data) => data.includes('"infVotes"'))).toBe(true);
  const shown = await cardFrame.evaluate(() => document.documentElement.outerHTML);
  for (const typed of [NAME, NOTE, REPLY]) {
    expect(heard.filter((data) => data.includes(typed))).toEqual([]);
    expect(shown).not.toContain(typed);
  }
});
