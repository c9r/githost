// Home's feed depth (lib/home/feed.ts): the merged reads page at 100, so Home follows
// the cursor back toward the marker, as deep as main's Home read (500 since the marker, 200
// without one), and never past the pages the page's budget leaves room for.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as ReadsClient from "@githost/repo/reads";
import { feedSince } from "../src/lib/home/feed.ts";

type Answer = ReadsClient.EventsAnswer;
type Event = Answer["events"][number];

/** A feed of `n` events, newest first, one a second back from `top`, paged 100 at a time. */
function feed(n: number, top = 1_000_000) {
  const events = Array.from({ length: n }, (_, i): Event => ({
    tenantId: 1,
    seq: n - i,
    repoId: 7,
    kind: "refs.pushed",
    actorId: 2,
    at: top - i * 1000,
    payload: {},
    subject: null,
    title: null,
  }));
  const page = (from: number): Answer => {
    const to = Math.min(from + 100, n);
    return {
      events: events.slice(from, to),
      cursor: to < n ? String(to) : null,
      tail: "t",
    };
  };
  const asked: string[] = [];
  const older = (cursor: string): Promise<Answer> => {
    asked.push(cursor);
    return Promise.resolve(page(Number(cursor)));
  };
  return { first: page(0), older, asked, at: (i: number) => top - i * 1000 };
}

void test("with a marker, it pages back until it passes the marker", async () => {
  const f = feed(1000);
  // The marker sits at the 250th event: three pages reach past it.
  const got = await feedSince(f.first, f.at(250), 10, f.older);
  assert.deepEqual(f.asked, ["100", "200"]);
  assert.equal(got.events.length, 300);
  assert.equal(got.cursor, "300");
  assert.equal(got.tail, "t");
});

void test("with a marker older than the feed's 500th event, it stops at 500 and says there's more", async () => {
  const f = feed(1000);
  const got = await feedSince(f.first, f.at(900), 10, f.older);
  assert.equal(f.asked.length, 4);
  assert.equal(got.events.length, 500);
  assert.notEqual(got.cursor, null);
});

void test("without a marker, it reads 200", async () => {
  const f = feed(1000);
  const got = await feedSince(f.first, undefined, 10, f.older);
  assert.deepEqual(f.asked, ["100"]);
  assert.equal(got.events.length, 200);
});

void test("a marker inside the first page, or a feed that ends, asks nothing more", async () => {
  const f = feed(1000);
  assert.equal(
    (await feedSince(f.first, f.at(40), 10, f.older)).events.length,
    100,
  );
  const short = feed(60);
  const got = await feedSince(short.first, short.at(500), 10, short.older);
  assert.deepEqual([f.asked, short.asked, got.cursor], [[], [], null]);
});

void test("the budget's room caps the pages, and none at all reads only the first", async () => {
  const f = feed(1000);
  assert.equal(
    (await feedSince(f.first, f.at(900), 2, f.older)).events.length,
    300,
  );
  const none = feed(1000);
  assert.equal(
    (await feedSince(none.first, none.at(900), -3, none.older)).events.length,
    100,
  );
  assert.deepEqual(none.asked, []);
});
