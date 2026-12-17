// Home's feed depth (lib/home/feed.ts): a first page of 100, then the rest back toward the marker
// in one read, as deep as main's Home read (500 since the marker, 200 without one), and none when
// the page's budget leaves no room.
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
  const page = (from: number, limit = 100): Answer => {
    const to = Math.min(from + limit, n);
    return {
      events: events.slice(from, to),
      cursor: to < n ? String(to) : null,
      tail: "t",
    };
  };
  const asked: [string, number][] = [];
  const older = (cursor: string, limit: number): Promise<Answer> => {
    asked.push([cursor, limit]);
    return Promise.resolve(page(Number(cursor), limit));
  };
  return { first: page(0), older, asked, at: (i: number) => top - i * 1000 };
}

void test("with a marker past the first page, it reads the rest to 500 in one more read", async () => {
  const f = feed(1000);
  const got = await feedSince(f.first, f.at(250), 10, f.older);
  assert.deepEqual(f.asked, [["100", 400]]);
  assert.equal(got.events.length, 500);
  assert.equal(got.cursor, "500");
  assert.equal(got.tail, "t");
});

void test("without a marker, it reads 200: the first page and one of 100", async () => {
  const f = feed(1000);
  const got = await feedSince(f.first, undefined, 10, f.older);
  assert.deepEqual(f.asked, [["100", 100]]);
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

void test("a feed shorter than the depth answers what it has, and says it's done", async () => {
  const f = feed(300);
  const got = await feedSince(f.first, f.at(299), 10, f.older);
  assert.equal(got.events.length, 300);
  assert.equal(got.cursor, null);
});

void test("no room in the budget reads only the first page", async () => {
  const none = feed(1000);
  assert.equal(
    (await feedSince(none.first, none.at(900), 0, none.older)).events.length,
    100,
  );
  assert.deepEqual(none.asked, []);
});
