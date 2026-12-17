import { NOTICE_ACCEPTED } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_ACCOUNT,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
  STAND_IN_ACCOUNT,
} from "../../../../../tests/helpers/googleStandIn";
import { type GoogleWorld, googleWorld } from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";

/**
 * The account rule, checked on every sequence of events up to its bound
 * (method bounded; INF-14501's approved plan, part 2: "a Google request
 * carries only the sign-in of the row it was called on, made with that
 * row's own client"):
 *
 * Every request a call on a Google row sends to Google carries a key of the
 * sign-in that row's account made with that row's own client, and a call on
 * a row that is gone sends nothing.
 *
 * Bound: three accounts, Ada with her client, Bo with his, and Cy with the
 * same client file as Ada's dropped again, and every sequence of three
 * events among: a call on each row, an hour passing (so the next call
 * renews its key), and removing Ada's row; each sequence ends with a call
 * on every row.
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

type Who = "ada" | "bo" | "cy";
type Event = `call ${Who}` | "hour" | "remove ada";
const EVENTS: Event[] = ["call ada", "call bo", "call cy", "hour", "remove ada"];
const LENGTH = 3;

const ACCOUNTS: Record<Who, { account: string; client: string; secret: string }> = {
  ada: { account: STAND_IN_ACCOUNT, client: OWN_CLIENT_ID, secret: OWN_CLIENT_SECRET },
  bo: { account: SECOND_ACCOUNT, client: SECOND_CLIENT_ID, secret: SECOND_CLIENT_SECRET },
  cy: { account: "cy.okafor@gmail.com", client: OWN_CLIENT_ID, secret: OWN_CLIENT_SECRET },
};

function sequences(length: number): Event[][] {
  if (length === 0) return [[]];
  return sequences(length - 1).flatMap((head) => EVENTS.map((event) => [...head, event]));
}

async function threeAccounts(): Promise<{
  world: GoogleWorld;
  ids: Record<Who, string>;
  rows: Record<Who, string>;
}> {
  const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
  const rows = {} as Record<Who, string>;
  for (const who of ["ada", "bo", "cy"] as const) {
    const { account, client, secret } = ACCOUNTS[who];
    world.google.knobs.account = account;
    const target = who === "ada" ? undefined : ({ add: true } as const);
    await world.binding.keepClient({ id: client, secret: Buffer.from(secret, "utf8") }, target);
    rows[who] = (await world.integrations.signIn("google", NOTICE_ACCEPTED, target)).id;
  }
  allowIntegrationReads(world.integrations);
  // A call names a row by its connection reference, as an agent must once a service has two connections;
  // the reference outlives a removed row, whose calls must then send nothing.
  const ids = { ...rows };
  for (const who of ["ada", "bo", "cy"] as const) {
    const ref = world.integrations.roster().find((entry) => entry.id === rows[who])?.connection;
    if (typeof ref !== "string") throw new Error(`${who}'s row has no connection reference`);
    rows[who] = ref;
  }
  return { world, ids, rows };
}

/** What the rule allows a call on `who`'s row to send, and whether it may send at all. */
async function callHolds(
  world: GoogleWorld,
  rows: Record<Who, string>,
  who: Who,
  removed: boolean,
): Promise<string[]> {
  const before = world.google.calls().length;
  const answer = await world.integrations
    .forTask("task-1")
    .call(
      rows[who],
      "search_mail",
      { max: 1 },
      undefined,
      "To perform the task’s requested action.",
    )
    .catch((error: unknown) => ({
      refused: "thrown",
      text: error instanceof Error ? error.message : String(error),
    }));
  const sent = world.google.calls().slice(before);
  const broken: string[] = [];
  if (removed) {
    if (sent.length > 0) broken.push(`${who}'s removed row sent ${sent.length} request(s)`);
    return broken;
  }
  if (answer.refused) broken.push(`${who}'s call was refused: ${answer.text}`);
  if (sent.length === 0) broken.push(`${who}'s call sent nothing`);
  for (const request of sent) {
    const grant = world.google.grantOf(request.authorization?.replace(/^Bearer /, "") ?? "");
    const { account, client } = ACCOUNTS[who];
    if (grant?.account !== account || grant?.client !== client)
      broken.push(
        `${who}'s call carried ${grant?.account ?? "no"} account's key with ${grant?.client ?? "no"} client`,
      );
  }
  return broken;
}

describe("a Google request carries its own row's sign-in", () => {
  it(`holds on every sequence of ${LENGTH} events among ${EVENTS.length}`, async () => {
    const all = sequences(LENGTH);
    expect(all).toHaveLength(EVENTS.length ** LENGTH);
    const broken: string[] = [];
    for (const sequence of all) {
      const { world, ids, rows } = await threeAccounts();
      let adaGone = false;
      const found: string[] = [];
      for (const event of [...sequence, "call ada", "call bo", "call cy"] as Event[]) {
        if (event === "hour") world.clock.now += 3_600_000;
        else if (event === "remove ada") {
          if (!adaGone) await world.integrations.remove(ids.ada);
          adaGone = true;
        } else {
          const who = event.slice("call ".length) as Who;
          found.push(...(await callHolds(world, rows, who, who === "ada" && adaGone)));
        }
      }
      if (found.length > 0) broken.push(`${sequence.join(", ")}: ${found.join("; ")}`);
      for (const run of cleanup.splice(0).reverse()) await run();
    }
    expect(broken).toEqual([]);
  }, 240_000);
});
