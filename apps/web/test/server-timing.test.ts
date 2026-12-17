// A page says what it waited on (Server-Timing): each Durable Object's and service's call, timed at
// the binding by the request's env (lib/services/timed.ts), the slowest first. A page someone finds
// slow is then read in their own browser, signed in as them (program#392 item 2).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, serverTiming, TIMED, timingLine } from "../src/lib/budget.ts";
import { timedEnv } from "../src/lib/services/timed.ts";

void test("names the slowest calls first, then how many more and their time", () => {
  const took = Array.from({ length: TIMED + 2 }, (_, i) => ({
    what: `TenantDomain /x/${String(i)}`,
    ms: i,
    at: 0,
  }));
  const header = serverTiming(900, took);
  const entries = header.split(", ");
  assert.equal(entries[0], "total;dur=900");
  assert.equal(
    entries[1],
    `c1;desc="TenantDomain /x/${String(TIMED + 1)}";dur=${String(TIMED + 1)}`,
  );
  // Past TIMED: the two fastest, together.
  assert.equal(entries.at(-1), 'more;desc="2 more";dur=1');
  assert.equal(entries.length, 1 + TIMED + 1);
});

void test("keeps a header's quoting safe whatever a path holds", () => {
  const header = serverTiming(5, [
    { what: 'RepoDomain /a"b\\c/é', ms: 2, at: 0 },
  ]);
  assert.equal(header, 'total;dur=5, c1;desc="RepoDomain /abc/?";dur=2');
});

void test("times each Durable Object's and service's call by binding and path, without its query", async () => {
  const budget = new Budget();
  const answer = (input: string): Promise<Response> =>
    Promise.resolve(new Response(input));
  const stub = { fetch: answer };
  const env = {
    TenantDomain: { getByName: (_name: string) => stub },
    AuthService: stub,
    PUBLIC_ORIGIN: "https://githost.example",
  };
  const timed = timedEnv(env, budget);
  await timed.TenantDomain.getByName("7").fetch(
    "http://tenant/statuses/since?q=1",
  );
  await timed.AuthService.fetch("http://auth/service/agents");
  assert.equal(timed.PUBLIC_ORIGIN, "https://githost.example");
  assert.deepEqual(
    budget.took.map((t) => t.what),
    ["TenantDomain /statuses/since", "AuthService /service/agents"],
  );
});

void test("a signed-in page's timing line lists each call by when it was asked, chrome included", async () => {
  const budget = new Budget();
  budget.began = Date.now() - 50;
  // The chrome's identify, then two calls the page made together after it.
  await budget.time("AccountDomain identify", () => Promise.resolve(1));
  budget.timed("TenantDomain /feed/events", 30, budget.began + 20);
  budget.timed("AuthService /agents", 10, budget.began + 21);
  const line = JSON.parse(
    timingLine(
      {
        route: "/",
        status: 200,
        viewer: { login: "c9r", kind: "user" },
        headersMs: 60,
        doneMs: 75,
      },
      budget.took,
    ),
  ) as { timing: string; route: string; calls: [string, number, number][] };
  assert.equal(line.timing, "page");
  assert.equal(line.route, "/");
  // In the order asked, whichever answered first: the chrome's call (asked about 50 ms in) last.
  assert.deepEqual(
    line.calls.map((c) => c[0]),
    [
      "TenantDomain /feed/events",
      "AuthService /agents",
      "AccountDomain identify",
    ],
  );
  assert.deepEqual(line.calls[0], ["TenantDomain /feed/events", 20, 30]);
});
