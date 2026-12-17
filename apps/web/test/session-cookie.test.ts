// The session check's log line (lib/session-cookie.ts): cookie names and counts, never a value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionCookieCounts, sessionLine } from "../src/lib/session-cookie.ts";

void test("counts each session cookie name, and never shows a value", () => {
  const counts = sessionCookieCounts(
    "__Host-githost_session=a1.secret; githost_bookmark=x; __Host-githost_session=a1.other; githost_session=a1.third",
  );
  assert.equal(counts, "__Host-githost_session×2,githost_session×1");
  assert.ok(!counts.includes("secret"));
});

void test("says none when no session cookie came", () => {
  assert.equal(sessionCookieCounts(null), "");
  assert.equal(sessionCookieCounts("githost_bookmark=x"), "");
  assert.equal(
    sessionLine({
      cookies: "",
      account: null,
      outcome: "anonymous",
      drop: false,
      method: "GET",
      rid: "r",
    }),
    "web session: account=none outcome=anonymous drop=false cookies=none method=GET rid=r",
  );
});
