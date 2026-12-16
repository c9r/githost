// A form's outcome across its redirect (lib/flash.ts): the redirect's answer stamps the outcome it
// carries, and the page after shows only an outcome its cookie stamps.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FLASH_COOKIE,
  carried,
  cookieFor,
  stamp,
  stamped,
  without,
} from "../src/lib/flash.ts";

const origin = new URL("https://githost.test/ada/notes/issues/1");
const valueOf = (setCookie: string | null): string | undefined =>
  setCookie === null
    ? undefined
    : new RegExp(`^${FLASH_COOKIE}=([^;]*)`).exec(setCookie)?.[1];

void test("a redirect to this origin carrying an outcome stamps it, and the page after shows it", async () => {
  const to = "/ada/notes/issues/1?done=Commented.#issuecomment-3";
  const set = await cookieFor(to, origin, true);
  assert.ok(set !== null);
  assert.match(set, /HttpOnly; SameSite=Lax; Path=\/; Max-Age=300; Secure$/);
  assert.equal(await stamped(new URL(to, origin), valueOf(set)), true);
});

void test("an outcome the cookie doesn't stamp isn't shown, nor one with no cookie at all", async () => {
  const set = await cookieFor("/x?done=Commented.", origin, false);
  const other = new URL("/x?done=Something+else.", origin);
  assert.equal(await stamped(other, valueOf(set)), false);
  assert.equal(await stamped(other, undefined), false);
  assert.equal(
    await stamped(new URL("/x?failed=No.", origin), valueOf(set)),
    false,
  );
});

void test("a page with no outcome needs no cookie, and an empty one is no outcome", async () => {
  assert.equal(
    await stamped(new URL("/x?q=is%3Aopen", origin), undefined),
    true,
  );
  assert.equal(await stamped(new URL("/x?done=", origin), undefined), true);
  assert.equal(carried(new URL("/x?done=&failed=", origin)), null);
});

void test("both keys, and a key given twice, are stamped together", async () => {
  const to = "/x?done=A.&failed=B.&done=C.";
  const set = await cookieFor(to, origin, false);
  assert.equal(await stamped(new URL(to, origin), valueOf(set)), true);
  assert.equal(
    await stamped(new URL("/x?done=A.&failed=B.", origin), valueOf(set)),
    false,
  );
});

void test("a redirect elsewhere, or with no outcome, sets nothing", async () => {
  assert.equal(
    await cookieFor("https://elsewhere.test/?done=Hi.", origin, true),
    null,
  );
  assert.equal(await cookieFor("/x?tab=files", origin, true), null);
  assert.equal(await cookieFor(null, origin, true), null);
});

void test("a page sent on without its outcome keeps its path and every other parameter", () => {
  assert.equal(
    without(
      new URL("/a/b/issues?q=is%3Aopen&done=Hi.&page=2&failed=No.", origin),
    ),
    "/a/b/issues?q=is%3Aopen&page=2",
  );
  assert.equal(without(new URL("/a/b?done=Hi.", origin)), "/a/b");
});

void test("the stamp is a SHA-256 in hex, the same for the same outcome", async () => {
  assert.match(await stamp("done=Hi."), /^[0-9a-f]{64}$/);
  assert.equal(await stamp("done=Hi."), await stamp("done=Hi."));
  assert.notEqual(await stamp("done=Hi."), await stamp("failed=Hi."));
});
