// The browser's bookmark cookie (lib/bookmark.ts): a render whose API calls wrote hands the
// write's x-githost-bookmark back as a short-lived cookie, and the browser's next renders send it
// on every API call, so a form post's redirect reads its own write.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOOKMARK_COOKIE,
  BOOKMARK_HEADER,
  Bookmarks,
} from "../src/lib/bookmark.ts";

const answer = (b: string | null) =>
  new Response(null, { headers: b !== null ? { [BOOKMARK_HEADER]: b } : {} });

void test("a write's bookmark becomes the cookie, HttpOnly, Lax, 60 s, Path=/", () => {
  const bm = new Bookmarks(null);
  assert.equal(bm.header(), null);
  bm.saw("POST", answer("accounts=0000001a,index=00000002"));
  assert.equal(bm.header(), "accounts=0000001a,index=00000002");
  assert.equal(
    bm.cookie(false),
    `${BOOKMARK_COOKIE}=accounts%3D0000001a%2Cindex%3D00000002; HttpOnly; SameSite=Lax; Path=/; Max-Age=60`,
  );
  assert.match(bm.cookie(true)!, /; Secure$/);
});

void test("the browser's cookie goes on the next render's calls, and reads don't reset it", () => {
  const bm = new Bookmarks("accounts=0000001a");
  assert.equal(bm.header(), "accounts=0000001a");
  bm.saw("GET", answer("accounts=0000001b"));
  bm.saw("HEAD", answer("accounts=0000001b"));
  assert.equal(bm.header(), "accounts=0000001a");
  assert.equal(
    bm.cookie(false),
    null,
    "a render that only read sets no cookie",
  );
});

void test("a later write in the same render moves the bookmark on", () => {
  const bm = new Bookmarks("accounts=01");
  bm.saw("PATCH", answer("accounts=02"));
  bm.saw("DELETE", answer(null));
  bm.saw("PUT", answer("accounts=03"));
  assert.equal(bm.header(), "accounts=03");
});
