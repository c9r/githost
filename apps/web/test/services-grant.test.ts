// A page's calls with the viewer's seal go through withSeal (lib/services/seal.ts, behind services),
// which wires lib/grant.ts: a stale grant gets one fresh seal from auth and one more call, and later
// calls in the request carry the fresh seal; a stranger's call is made once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BUDGET, Budget, RETRIES } from "../src/lib/budget.ts";
import { sealHolder } from "../src/lib/services/seal.ts";

const stale = (): HttpError =>
  new HttpError({ status: 401, type: "grant-stale", message: "stale" });

function make(
  seal: string | null,
  fresh: string | null,
  budget = new Budget(BUDGET, true),
) {
  let verified = 0;
  const s = sealHolder(
    seal,
    () => {
      verified++;
      return Promise.resolve(fresh);
    },
    (why, calls) => budget.retry(why, calls),
  );
  return { s, budget, verified: () => verified };
}

void test("a stale grant gets one fresh seal, which later calls carry", async () => {
  const m = make("v2.old", "v2.new");
  const seen: (string | null)[] = [];
  const v = await m.s.withSeal((on) => {
    seen.push(on);
    return on === "v2.old" ? Promise.reject(stale()) : Promise.resolve("ok");
  });
  assert.equal(v, "ok");
  assert.deepEqual(seen, ["v2.old", "v2.new"]);
  assert.equal(m.verified(), 1);
  assert.equal(m.s.seal, "v2.new");
  assert.deepEqual(m.budget.log, ["retry (2): grant-stale"]);
  assert.equal(m.budget.retried, 2);
  const later = await m.s.withSeal((on) => Promise.resolve(on));
  assert.equal(later, "v2.new");
});

void test("a second stale refusal is the refusal, not a loop", async () => {
  const m = make("v2.old", "v2.new");
  let calls = 0;
  await assert.rejects(
    m.s.withSeal(() => {
      calls++;
      return Promise.reject(stale());
    }),
    (e: unknown) => e instanceof HttpError && e.type === "grant-stale",
  );
  assert.equal(calls, 2);
  assert.equal(m.verified(), 1);
});

void test("when auth refuses a fresh seal, the stale refusal stands", async () => {
  const m = make("v2.old", null);
  let calls = 0;
  await assert.rejects(
    m.s.withSeal(() => {
      calls++;
      return Promise.reject(stale());
    }),
  );
  assert.equal(calls, 1);
});

void test("a stranger's call is made once, with no seal", async () => {
  const m = make(null, "v2.new");
  const seen: (string | null)[] = [];
  await assert.rejects(
    m.s.withSeal((on) => {
      seen.push(on);
      return Promise.reject(stale());
    }),
  );
  assert.deepEqual(seen, [null]);
  assert.equal(m.verified(), 0);
});

const pending = (): HttpError =>
  new HttpError({
    status: 503,
    type: "grant-pending",
    message: "retry shortly",
    retryAfter: 0,
  });

/** A page that has made all but one of its BUDGET calls, then this one through withSeal. */
async function fullPage(
  refusals: HttpError[],
): Promise<{ m: ReturnType<typeof make>; calls: number; answer: unknown }> {
  const m = make("v2.old", "v2.new");
  for (let i = 1; i < BUDGET; i++) m.budget.spend(`call ${String(i)}`);
  const queue = [...refusals];
  let calls = 0;
  const answer = await m.s
    .withSeal(() => {
      calls++;
      m.budget.spend("the last call");
      const e = queue.shift();
      return e === undefined ? Promise.resolve("ok") : Promise.reject(e);
    })
    .catch((e: unknown) => e);
  return { m, calls, answer };
}

void test("a page at its full count that meets grant-stale still answers, its retry counted apart", async () => {
  const { m, calls, answer } = await fullPage([stale()]);
  assert.equal(answer, "ok");
  assert.equal(calls, 2);
  assert.equal(m.verified(), 1);
  assert.equal(m.budget.used, BUDGET);
  assert.equal(m.budget.retried, 2);
});

void test("a page at its full count that meets grant-pending still answers, its retries counted apart", async () => {
  const { m, calls, answer } = await fullPage([pending(), pending()]);
  assert.equal(answer, "ok");
  assert.equal(calls, 3);
  assert.equal(m.budget.used, BUDGET);
  assert.equal(m.budget.retried, 2);
});

void test("once the page's retries are spent, the refusal stands, and the page's count is never passed", async () => {
  const budget = new Budget(BUDGET, true);
  const m = make("v2.old", "v2.new", budget);
  let calls = 0;
  const refusing = () => {
    calls++;
    budget.spend("a call");
    return Promise.reject(pending());
  };
  // Each call is refused as pending until its tries run out: 2 retries each, RETRIES in all.
  for (let i = 0; i < RETRIES / 2; i++)
    await assert.rejects(
      m.s.withSeal(refusing),
      (e: unknown) => e instanceof HttpError && e.type === "grant-pending",
    );
  assert.equal(budget.retried, RETRIES);
  const before = calls;
  await assert.rejects(
    m.s.withSeal(refusing),
    (e: unknown) => e instanceof HttpError && e.type === "grant-pending",
  );
  assert.equal(calls - before, 1, "no retry past the page's cap");
  assert.equal(budget.retried, RETRIES);
  assert.ok(budget.used + budget.retried <= BUDGET + RETRIES);
});
