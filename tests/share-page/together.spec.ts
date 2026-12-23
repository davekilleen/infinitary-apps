import { expect, test } from "@playwright/test";
import { envelope, notes, open, option, share } from "./helpers";

/**
 * The captain's "multiplayer" (INF-14427): two people on one link at once see each other's votes and notes live,
 * and a person who has not voted on a question sees only how many voted (question 3, "After they vote").
 */
test("two browsers vote and write at once and see each other", async ({ browser }) => {
  const shared = await share(envelope(0));
  const one = await browser.newContext();
  const two = await browser.newContext();
  const first = await one.newPage();
  const second = await two.newPage();
  const [a, b] = await Promise.all([open(first, shared.url), open(second, shared.url)]);
  const under = (frame: typeof a) => frame.locator("[data-inf-vote-under]").first();

  await (await option(a, "pace", "monthly")).click();
  await expect(under(a)).toContainText("Your vote counts.");
  // The second browser has not voted: a count, never the split.
  await expect(under(b)).toHaveText("1 vote so far. Vote to see how it went.");
  await expect(b.locator("[data-inf-vote-count]")).toHaveCount(0);

  await Promise.all([
    option(b, "pace", "weekly").then((title) => title.click()),
    (async () => {
      await first
        .getByPlaceholder("Your note. Everyone with the link sees it.")
        .fill("Monthly gives time to read.");
      await first.getByRole("button", { name: "Post" }).click();
    })(),
  ]);
  await expect(under(b)).toContainText("Your vote counts.");
  // Both now see the split: one each.
  await expect(a.locator("[data-inf-vote-count]")).toHaveText(["1", "1", "0", "0"]);
  await expect(b.locator("[data-inf-vote-count]")).toHaveText(["1", "1", "0", "0"]);
  await expect((await notes(second)).locator(".note")).toContainText("Monthly gives time to read.");
  await one.close();
  await two.close();
});

/** A question that takes several answers counts each, and a vote taken back leaves the other browser's split at once. */
test("several answers count apart and a vote taken back leaves both browsers' split", async ({
  browser,
}) => {
  const shared = await share(envelope(0));
  const one = await browser.newContext();
  const two = await browser.newContext();
  const [a, b] = await Promise.all([
    one.newPage().then((page) => open(page, shared.url)),
    two.newPage().then((page) => open(page, shared.url)),
  ]);
  const kinds = (frame: typeof a) => frame.locator('fieldset:has(input[name="kinds"])');
  const counts = (frame: typeof a) => kinds(frame).locator("[data-inf-vote-count]");

  await (await option(a, "kinds", "fiction")).click();
  await expect(kinds(a).locator("[data-inf-vote-mine]")).toHaveCount(1);
  await (await option(a, "kinds", "work")).click();
  await expect(kinds(a).locator("[data-inf-vote-mine]")).toHaveCount(2);
  await (await option(b, "kinds", "fiction")).click();
  // Fiction, books about work, essays, something else.
  await expect(counts(a)).toHaveText(["2", "1", "0", "0"]);
  await expect(counts(b)).toHaveText(["2", "1", "0", "0"]);

  // The question's line sits just after its fieldset and names it.
  await a
    .locator('[data-inf-vote-act][data-inf-vote-name="kinds"]', { hasText: "Take it back" })
    .click();
  await expect(kinds(a).locator("[data-inf-vote-mine]")).toHaveCount(0);
  await expect(counts(b)).toHaveText(["1", "0", "0", "0"]);
  await one.close();
  await two.close();
});
