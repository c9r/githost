// Long lists (lib/paging.ts): a page's count is exact only when the API says so or it holds the
// last page, else a lower bound that reads "100+"; a numbered pager's window; a list inside a page
// read as its first page, one slice and its last page, never more.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  atLeast,
  exactly,
  fromList,
  keyAt,
  keyLinks,
  nameKey,
  moreWindow,
  pageWindow,
  paged,
  tallyText,
  tallyWords,
  type Paged,
} from "../src/lib/paging.ts";

const h = (o: Record<string, string>) => new Headers(o);
const link = (rels: Record<string, number>) =>
  Object.entries(rels)
    .map(([r, n]) => `<http://x/l?per_page=50&page=${n}>; rel="${r}"`)
    .join(", ");

void test("a count is the API's total, or exact on the last page, or a lower bound", () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  assert.deepEqual(
    paged(
      items,
      h({ "x-total-count": "131", link: link({ next: 2, last: 3 }) }),
      1,
      50,
    ).total,
    exactly(131),
  );
  // No next: everything so far is the list.
  assert.deepEqual(
    paged(items.slice(0, 31), h({ link: link({ prev: 2 }) }), 3, 50).total,
    exactly(131),
  );
  // A last page and no total: more than every page but the last.
  assert.deepEqual(
    paged(items, h({ link: link({ next: 2, last: 4 }) }), 1, 50).total,
    atLeast(150),
  );
  // Only next: past this page.
  const p = paged(items, h({ link: link({ next: 2 }) }), 1, 50);
  assert.deepEqual(p.total, atLeast(50));
  assert.equal(p.last, null);
  assert.equal(p.next, 2);
});

void test("a key-paged next (after=) gives the next page's number and the key", () => {
  const p = paged(
    [1, 2],
    h({ link: '<http://x/l?per_page=2&after=bob>; rel="next"' }),
    1,
    2,
  );
  assert.equal(p.next, 2);
  assert.equal(p.after, "bob");
});

void test("a lower bound reads 100+, and words agree in number", () => {
  assert.equal(tallyText(atLeast(100)), "100+");
  assert.equal(tallyText(exactly(1284)), "1,284");
  assert.equal(tallyWords(exactly(1), "member"), "1 member");
  assert.equal(tallyWords(atLeast(1), "member"), "1+ members");
  assert.equal(tallyWords(exactly(128), "member"), "128 members");
});

void test("the pager shows the ends and one either side of the current, gaps as null", () => {
  assert.deepEqual(pageWindow(5, 12), [1, null, 4, 5, 6, null, 12]);
  assert.deepEqual(pageWindow(1, 3), [1, 2, 3]);
  assert.deepEqual(pageWindow(3, 5), [1, 2, 3, 4, 5]);
  // A gap of one page shows the page instead.
  assert.deepEqual(pageWindow(4, 8), [1, 2, 3, 4, 5, null, 8]);
  assert.deepEqual(pageWindow(1, 1), [1]);
});

void test("a ListPage without a last page but with a next has an unknown last", () => {
  const p = fromList({ items: [1, 2], page: 1, next: 2, last: 1 }, 2);
  assert.equal(p.last, null);
  assert.deepEqual(p.total, atLeast(2));
  assert.deepEqual(
    fromList({ items: [1], page: 3, next: null, last: 3 }, 2).total,
    exactly(5),
  );
});

/** A list of `n` numbers paged by `per`, as the API answers it, and which pages were read. */
function list(n: number, per: number) {
  const read: number[] = [];
  const last = Math.max(1, Math.ceil(n / per));
  const fn = (page: number): Promise<Paged<number>> => {
    read.push(page);
    const items = Array.from(
      { length: Math.max(0, Math.min(per, n - (page - 1) * per)) },
      (_, i) => (page - 1) * per + i + 1,
    );
    return Promise.resolve({
      items,
      page,
      perPage: per,
      next: page < last ? page + 1 : null,
      after: null,
      last,
      total: exactly(n),
    });
  };
  return { fn, read };
}

void test("a short list is read once and shown whole", async () => {
  const l = list(80, 100);
  const w = await moreWindow(l.fn, 1);
  assert.equal(w.head.length, 80);
  assert.equal(w.more, null);
  assert.deepEqual(l.read, [1]);
});

void test("a long list keeps its first page and its newest, and says how many are between", async () => {
  const l = list(230, 100);
  const w = await moreWindow(l.fn, 1);
  assert.equal(w.head.at(-1), 100);
  assert.deepEqual(
    w.tail,
    Array.from({ length: 30 }, (_, i) => 201 + i),
  );
  assert.deepEqual(w.more, { n: exactly(100), page: 2 });
  assert.deepEqual(
    l.read.sort((a, b) => a - b),
    [1, 3],
  );
});

void test("Load more reads one slice: at most three pages, whatever the length", async () => {
  const l = list(1000, 100);
  const w = await moreWindow(l.fn, 5);
  assert.deepEqual(
    l.read.sort((a, b) => a - b),
    [1, 5, 10],
  );
  assert.equal(w.chunk[0], 401);
  assert.deepEqual(w.earlier, { n: exactly(300), page: 4 });
  assert.deepEqual(w.more, { n: exactly(400), page: 6 });
  // The slice next to the last page leaves nothing hidden after it.
  const m = list(1000, 100);
  const end = await moreWindow(m.fn, 9);
  assert.equal(end.more, null);
});

void test("paged: an empty page past the end claims no count and no last page", () => {
  const p = paged([], new Headers(), 2, 30);
  assert.equal(p.last, null);
  assert.deepEqual(p.total, { n: 0, exact: false });
});

void test("a list read forward by key steps back over the keys its URL keeps", () => {
  const base = "https://h/orgs/o/people";
  const visit = (href: string | undefined): URL =>
    new URL("https://h" + (href ?? ""));
  const first = new URL(base);
  const at1 = keyAt(first);
  assert.deepEqual(at1, { after: null, trail: [] });
  const l1 = keyLinks(first, at1, "50");
  assert.equal(l1.previous, undefined);
  assert.equal(l1.next, "/orgs/o/people?after=50");
  const second = visit(l1.next);
  const l2 = keyLinks(second, keyAt(second), "120");
  assert.equal(l2.previous, "/orgs/o/people");
  assert.equal(l2.next, "/orgs/o/people?after=120&trail=50");
  const third = visit(l2.next);
  const l3 = keyLinks(third, keyAt(third), null);
  assert.equal(l3.previous, "/orgs/o/people?after=50");
  assert.equal(l3.next, undefined);
  // A trail on the first page, or one that isn't keys, is ignored; other parameters stay.
  assert.deepEqual(keyAt(new URL(base + "?trail=5")), {
    after: null,
    trail: [],
  });
  assert.deepEqual(keyAt(new URL(base + "?after=9&trail=x,3,-1,0")), {
    after: "9",
    trail: ["3"],
  });
  assert.equal(
    keyLinks(new URL(base + "?q=a&page=2"), { after: null, trail: [] }, "7")
      .next,
    "/orgs/o/people?q=a&after=7",
  );
  // Names key an owner's agents; a comma or a space is no name.
  assert.deepEqual(
    keyAt(new URL(base + "?after=review-bot&trail=a.b,x y,c_d"), nameKey),
    {
      after: "review-bot",
      trail: ["a.b", "c_d"],
    },
  );
});
