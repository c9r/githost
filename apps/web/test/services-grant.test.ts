// A page's calls with the viewer's seal go through withSeal (lib/services/seal.ts, behind services),
// which wires lib/grant.ts: a stale grant gets one fresh seal from auth and one more call, and later
// calls in the request carry the fresh seal; a stranger's call is made once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { Budget } from "../src/lib/budget.ts";
import { sealHolder } from "../src/lib/services/seal.ts";

const stale = (): HttpError =>
  new HttpError({ status: 401, type: "grant-stale", message: "stale" });

function make(seal: string | null, fresh: string | null) {
  const budget = new Budget();
  let verified = 0;
  const s = sealHolder(
    seal,
    () => {
      verified++;
      return Promise.resolve(fresh);
    },
    (what) => budget.spend(what),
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
  assert.deepEqual(m.budget.log, ["auth verify (fresh seal)"]);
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
