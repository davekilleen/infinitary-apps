import { existsSync } from "node:fs";
import { join } from "node:path";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GoogleStandIn,
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_ACCOUNT,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
  STAND_IN_ACCOUNT,
} from "../../../../../tests/helpers/googleStandIn";
import { type GoogleWorld, googleWorld } from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { GoogleSignInStore } from "./store";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

// Secrets zero-fills a value once it keeps it, so each keep gets its own copy.
const client = (id: string, secret: string) => ({ id, secret: Buffer.from(secret, "utf8") });

/** Ada's account with her client, then Bo's with his, each signed in on Google's page as that account. */
async function twoAccounts(): Promise<GoogleWorld & { second: string }> {
  const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
  await world.binding.keepClient(client(OWN_CLIENT_ID, OWN_CLIENT_SECRET));
  await world.integrations.signIn("google", NOTICE_ACCEPTED);
  world.google.knobs.account = SECOND_ACCOUNT;
  await world.binding.keepClient(client(SECOND_CLIENT_ID, SECOND_CLIENT_SECRET), { add: true });
  const { id: second } = await world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true });
  allowIntegrationReads(world.integrations);
  return { ...world, second };
}

/** A row's connection reference, which an agent names once a service has two connections. */
const refOf = (world: GoogleWorld, row: string) =>
  String(world.integrations.roster().find((entry) => entry.id === row)?.connection ?? row);

const search = (world: GoogleWorld, row: string) =>
  world.integrations
    .forTask("task-1")
    .call(
      refOf(world, row),
      "search_mail",
      { max: 1 },
      undefined,
      "To perform the task’s requested action.",
    );

/** The account and client Google issued the newest Gmail call's key to. */
const lastCaller = (google: GoogleStandIn) => {
  const call = google.calls("gmail").at(-1);
  return google.grantOf(call?.authorization?.replace(/^Bearer /, "") ?? "");
};

/**
 * INF-14501's approved plan, part 2 ("google-accounts"): "two Google rows
 * read and send as their own accounts; signing one out leaves the other
 * working"; "Signing in again as a different account never swaps the row:
 * the app offers to add it".
 */
describe("several Google accounts", () => {
  it("keeps each account as its own row, which calls Google as that account with its own client", async () => {
    const world = await twoAccounts();
    const rows = world.integrations.view().integrations;
    expect(rows.map((row) => [row.id, row.account])).toEqual([
      ["google", STAND_IN_ACCOUNT],
      [world.second, SECOND_ACCOUNT],
    ]);
    expect(world.second).toMatch(/^google-[a-z0-9]{8,40}$/);

    expect((await search(world, "google")).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: STAND_IN_ACCOUNT, client: OWN_CLIENT_ID });
    expect((await search(world, world.second)).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: SECOND_ACCOUNT, client: SECOND_CLIENT_ID });
  });

  it("keeps the first account's files where an older build reads them, and each further one in its own folder", async () => {
    const world = await twoAccounts();
    expect(new GoogleSignInStore(world.dir).read()?.client).toBe(OWN_CLIENT_ID);
    const slot = world.second.slice("google-".length);
    const folder = join(world.dir, "google-accounts", slot);
    expect(existsSync(join(folder, "google.json"))).toBe(true);
    expect(new GoogleSignInStore(folder).read()?.client).toBe(SECOND_CLIENT_ID);
  });

  it("leaves the other account working when one is signed out", async () => {
    const world = await twoAccounts();
    await world.integrations.remove("google");
    // The account left keeps Google's own name and carries no renamed note.
    expect(
      world.integrations.view().integrations.map((row) => [row.name, row.account, row.renamed]),
    ).toEqual([["Google", SECOND_ACCOUNT, undefined]]);
    world.clock.now += 3_600_000;
    expect((await search(world, world.second)).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: SECOND_ACCOUNT, client: SECOND_CLIENT_ID });
  });

  it("lets the account left take back Google's name, or reset to it, once the first is removed", async () => {
    // INF-15015's review of this change, F9: a name the app gives a row is never refused back to it.
    const world = await twoAccounts();
    await world.integrations.remove("google");
    const nameOf = () => world.integrations.view().integrations.map((row) => row.name);
    world.integrations.configure(world.second, { name: "Bo's mail" });
    expect(nameOf()).toEqual(["Bo's mail"]);
    world.integrations.configure(world.second, { name: "Google" });
    expect(nameOf()).toEqual(["Google"]);
    world.integrations.configure(world.second, { name: "Bo's mail" });
    world.integrations.configure(world.second, { name: null });
    expect(nameOf()).toEqual(["Google"]);
  });

  it("offers a sign-in that came back as another account instead of swapping the row", async () => {
    const world = await twoAccounts();
    world.google.knobs.account = "cy.okafor@gmail.com";
    await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });

    const view = world.integrations.view();
    expect(view.integrations.map((row) => row.account)).toEqual([STAND_IN_ACCOUNT, SECOND_ACCOUNT]);
    expect(view.otherAccount).toEqual({
      kind: "google",
      connection: "google",
      account: "cy.okafor@gmail.com",
    });

    const { id } = await world.integrations.answerOtherAccount("google", true);
    const after = world.integrations.view();
    expect(after.otherAccount).toBeUndefined();
    expect(after.integrations.map((row) => row.account)).toEqual([
      STAND_IN_ACCOUNT,
      SECOND_ACCOUNT,
      "cy.okafor@gmail.com",
    ]);
    allowIntegrationReads(world.integrations);
    expect((await search(world, id ?? "")).refused).toBeUndefined();
    // The added account signed in with the client of the row it was offered on.
    expect(lastCaller(world.google)).toEqual({
      account: "cy.okafor@gmail.com",
      client: OWN_CLIENT_ID,
    });
    expect((await search(world, "google")).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: STAND_IN_ACCOUNT, client: OWN_CLIENT_ID });
  });

  it("lets an offered sign-in go on Not now without ending the row's own sign-in", async () => {
    const world = await twoAccounts();
    world.google.knobs.account = "cy.okafor@gmail.com";
    await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
    const before = world.google.revoked.length;
    await world.integrations.answerOtherAccount("google", false);

    expect(world.integrations.view().otherAccount).toBeUndefined();
    expect(world.google.revoked.length).toBe(before + 1);
    expect(world.integrations.view().integrations).toHaveLength(2);
    expect((await search(world, "google")).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: STAND_IN_ACCOUNT, client: OWN_CLIENT_ID });
  });

  it("refuses to add an account another row already holds, and keeps that row's sign-in", async () => {
    const world = await twoAccounts();
    world.google.knobs.account = SECOND_ACCOUNT;
    await world.binding.keepClient(client(SECOND_CLIENT_ID, SECOND_CLIENT_SECRET), { add: true });
    await expect(
      world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true }),
    ).rejects.toThrow(`${SECOND_ACCOUNT} is already connected`);
    // The same account and client are one grant at Google, so the refusal revoked nothing.
    expect(world.google.revoked).toEqual([]);
    expect(world.integrations.view().integrations).toHaveLength(2);
    expect((await search(world, world.second)).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: SECOND_ACCOUNT, client: SECOND_CLIENT_ID });
  });

  it("keeps another row's sign-in on the same client when an add fails before Google says whose it is", async () => {
    // INF-15015's review of this change, F3: Google's revoke ends the account's whole grant to the client.
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.binding.keepClient(client(OWN_CLIENT_ID, OWN_CLIENT_SECRET));
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await world.binding.keepClient(client(OWN_CLIENT_ID, OWN_CLIENT_SECRET), { add: true });
    // The person picks the first row's account on Google's page and leaves Gmail unticked.
    world.google.knobs.consent.grant = world.google.knobs.consent.grant.filter(
      (scope) => !scope.endsWith("/gmail.modify"),
    );
    await expect(
      world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true }),
    ).rejects.toThrow("Google did not grant the Gmail permission.");
    expect(world.google.revoked).toEqual([]);
    allowIntegrationReads(world.integrations);
    expect((await search(world, "google")).refused).toBeUndefined();
    expect(lastCaller(world.google)).toEqual({ account: STAND_IN_ACCOUNT, client: OWN_CLIENT_ID });
  });

  it("asks only the account Google stopped to sign in again", async () => {
    const world = await twoAccounts();
    world.google.revokeAccount(SECOND_ACCOUNT);
    await search(world, world.second);
    await search(world, "google");
    expect(world.integrations.view().integrations.map((row) => [row.id, row.health])).toEqual([
      ["google", "ok"],
      [world.second, "needs_reauth"],
    ]);
  });

  it("refuses a sign-in for a row that is gone", async () => {
    const world = await twoAccounts();
    await world.integrations.remove(world.second);
    await expect(
      world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: world.second }),
    ).rejects.toThrow("That Google account is no longer connected.");
  });
});
