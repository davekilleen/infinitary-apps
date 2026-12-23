import { expect, it } from "vitest";
import { type ForgeApi, fromPlace, heldFrom, OversizedAnswer, smallerPage } from "./api";

/**
 * Bounded check of INF-16134's two rules for a list read past the cap and
 * read again at a smaller page (docs/forge.md, "Caps"):
 *
 * 1. The smaller page serves the list from the asked place on, and the
 *    host's next page at the new size starts right after the last item it
 *    served, so no item is left out or served twice.
 * 2. The smaller page asks for as many items from the asked place as fit,
 *    and serves at least one.
 *
 * Every case: each host's way of placing a page - GitHub's page number and
 * its `after` cursor, Bitbucket's `pagelen`, Data Center's `start` - every
 * asked size from 1 to 100, asked pages 1 to 4 (1 to 3 on Bitbucket), up to
 * two items already left out of the asked page, and every number of items
 * that fit short of the whole page; then once more for a smaller page that
 * itself passes the cap with one item fewer than it serves, or one.
 */

type Paging = Pick<ForgeApi, "defaultPerPage" | "pageParam" | "cursorParams">;
type Item = { id: number };

const GITHUB: Paging = { defaultPerPage: 30, cursorParams: ["after"] };
const BITBUCKET: Paging = { defaultPerPage: 10, pageParam: "pagelen" };
const DATA_CENTER: Paging = { defaultPerPage: 25, pageParam: "limit" };

/** The list a host pages: each item names its own place in it. */
const LIST: Item[] = Array.from({ length: 1000 }, (_, id) => ({ id }));
const cursorOf = (item: Item) => Buffer.from(`cursor:v2:${item.id}`).toString("base64");

/**
 * The items a host answers a path with, by its documented paging: GitHub's
 * `after` starts right after its cursor whatever the page number, Data
 * Center's `start` counts items from the list's start, and otherwise page `p`
 * at size `n` holds the items from (p - 1) * n.
 */
function hostAnswer(path: string, paging: Paging): Item[] {
  const query = new URL(path, "https://api.example").searchParams;
  const size = Number(query.get(paging.pageParam ?? "per_page") ?? paging.defaultPerPage);
  const after = query.get("after");
  const start =
    after !== null
      ? LIST.findIndex((item) => cursorOf(item) === after) + 1
      : query.has("start")
        ? Number(query.get("start"))
        : (Number(query.get("page") ?? 1) - 1) * size;
  return LIST.slice(start, start + size);
}

/** The host's next page after `path` answered `items`, as its link names it. */
function hostNext(path: string, items: Item[]): string {
  const [part, query = ""] = path.split("?");
  const next = new URLSearchParams(query);
  const last = items.at(-1) ?? { id: -1 };
  if (next.has("after")) next.set("after", cursorOf(last));
  if (next.has("start")) next.set("start", String(last.id + 1));
  else next.set("page", String(Number(next.get("page") ?? 1) + 1));
  return `${part}?${next}`;
}

const bytes = (items: Item[]) => Buffer.byteLength(JSON.stringify(items));

/** The items a read serves of `path`'s answer after leaving out `skip`. */
function served(path: string, skip: number, paging: Paging): Item[] {
  const body = JSON.stringify(hostAnswer(path, paging));
  const answer = {
    status: 200,
    requestId: null,
    rateLimit: null,
    retryAfterSeconds: null,
    link: null,
    body,
  };
  return JSON.parse(fromPlace(answer, skip).body);
}

/**
 * Read `path` again at a smaller page once its answer, without the first
 * `skip` items, passes a bound that only its first `fit` items meet, and
 * check both rules from `place`. Returns the smaller page and what it serves.
 */
function shrinkFrom(
  path: string,
  skip: number,
  fit: number,
  place: number,
  paging: Paging,
): { path: string; skip: number; items: Item[] } {
  const page = hostAnswer(path, paging);
  const whole = JSON.stringify(page);
  const max = bytes(page.slice(skip, skip + fit));
  const held = heldFrom(new OversizedAnswer(Buffer.byteLength(whole), whole), skip);
  const smaller = smallerPage(path, held, paging, max, skip);
  const label = `${path} skip=${skip} fit=${fit}`;
  if ("refused" in smaller) throw new Error(`${label}: ${smaller.refused}`);
  const items = served(smaller.path, smaller.skip, paging);
  // Rule 2: as many items from the asked place as fit, at least one served.
  expect(smaller.perPage, label).toBe(fit);
  expect(items.length, label).toBeGreaterThanOrEqual(1);
  expect(bytes(items), label).toBeLessThanOrEqual(max);
  // Rule 1: from the asked place on, and the next page right after it.
  expect(
    items.map((item) => item.id),
    label,
  ).toEqual(Array.from({ length: items.length }, (_, index) => place + index));
  const next = hostAnswer(hostNext(smaller.path, hostAnswer(smaller.path, paging)), paging);
  expect(next[0]?.id, label).toBe(place + items.length);
  return { path: smaller.path, skip: smaller.skip, items };
}

/** Both rules for one asked read, and again for a smaller page that passes the cap too. */
function checkRead(path: string, skip: number, place: number, paging: Paging): number {
  let cases = 0;
  const asked = hostAnswer(path, paging).length - skip;
  for (let fit = 1; fit < asked; fit += 1) {
    const first = shrinkFrom(path, skip, fit, place, paging);
    cases += 1;
    const count = first.items.length;
    for (const fit2 of new Set([1, count - 1])) {
      if (fit2 < 1 || fit2 >= count) continue;
      shrinkFrom(first.path, first.skip, fit2, place, paging);
      cases += 1;
    }
  }
  return cases;
}

it("serves a smaller page of a numbered list from the asked place, as many items as fit, on GitHub and Bitbucket", () => {
  let cases = 0;
  for (const [paging, list, sizeParam, pages] of [
    [GITHUB, "/repos/octo/meter/pulls", "per_page", 4],
    [BITBUCKET, "/repositories/octo/meter/pullrequests", "pagelen", 3],
  ] as const) {
    for (let size = 1; size <= 100; size += 1) {
      for (let page = 1; page <= pages; page += 1) {
        for (let skip = 0; skip <= 2 && skip < size - 1; skip += 1) {
          const path = `${list}?state=OPEN&${sizeParam}=${size}${page === 1 ? "" : `&page=${page}`}`;
          cases += checkRead(path, skip, (page - 1) * size + skip, paging);
        }
      }
    }
    // A read that names no page size asked for the host's own.
    cases += checkRead(`${list}?page=3`, 0, 2 * paging.defaultPerPage, paging);
  }
  expect(cases).toBeGreaterThan(100_000);
});

it("serves a smaller page of a list GitHub places by a cursor or Data Center by its start from that place, as many items as fit", () => {
  let cases = 0;
  for (let size = 1; size <= 100; size += 1) {
    for (const place of [0, 47, 333]) {
      for (const page of [null, 2, 7]) {
        const after =
          place === 0 ? "" : `&after=${encodeURIComponent(cursorOf({ id: place - 1 }))}`;
        const path = `/repos/octo/meter/issues?state=open&per_page=${size}${after}${page === null ? "" : `&page=${page}`}`;
        if (place > 0 || page === null) cases += checkRead(path, 0, place, GITHUB);
      }
      cases += checkRead(
        `/rest/api/latest/projects/OCTO/repos/meter/pull-requests?start=${place}&limit=${size}`,
        0,
        place,
        DATA_CENTER,
      );
    }
  }
  expect(cases).toBeGreaterThan(20_000);
});
