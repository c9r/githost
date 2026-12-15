// A grant refusal (src/lib/grant.ts): `grant-pending` waits and retries with the same seal, a bounded
// number of times; `grant-stale` re-verifies once and never loops.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { GrantStale } from "../src/lib/code/reads.ts";
import { PENDING_TRIES, withGrant } from "../src/lib/grant.ts";

const pending = (retryAfter?: number) =>
  new HttpError({
    status: 503,
    type: "grant-pending",
    message: "retry shortly",
    retryAfter,
  });
const stale = () =>
  new HttpError({ status: 401, type: "grant-stale", message: "stale" });

/** A call that throws `errors` in turn, then answers the seal it got; and what happened. */
function world(errors: Error[], fresh: string | null = "fresh") {
  const seals: string[] = [];
  const slept: number[] = [];
  let verifies = 0;
  const queue = [...errors];
  return {
    seals,
    slept,
    verifies: () => verifies,
    deps: {
      seal: "first",
      reverify: () => {
        verifies++;
        return Promise.resolve(fresh);
      },
      sleep: (ms: number) => {
        slept.push(ms);
        return Promise.resolve();
      },
    },
    call: (seal: string) => {
      seals.push(seal);
      const e = queue.shift();
      return e === undefined
        ? Promise.resolve(`ok:${seal}`)
        : Promise.reject(e);
    },
  };
}

void test("an answer is the first call's, with no wait and no verify", async () => {
  const w = world([]);
  assert.deepEqual(await withGrant(w.deps, w.call), {
    value: "ok:first",
    seal: "first",
  });
  assert.deepEqual([w.seals, w.slept, w.verifies()], [["first"], [], 0]);
});

void test("grant-pending waits out Retry-After and calls again with the same seal", async () => {
  const w = world([pending(2), pending(2)]);
  assert.equal((await withGrant(w.deps, w.call)).value, "ok:first");
  assert.deepEqual(w.seals, ["first", "first", "first"]);
  assert.deepEqual(w.slept, [2000, 2000]);
  assert.equal(w.verifies(), 0);
});

void test("grant-pending gives up after its tries, and a long Retry-After is cut short", async () => {
  const w = world(
    Array.from({ length: PENDING_TRIES + 1 }, () => pending(600)),
  );
  await assert.rejects(withGrant(w.deps, w.call), (e: unknown) => {
    assert.ok(e instanceof HttpError);
    assert.equal(e.type, "grant-pending");
    return true;
  });
  assert.equal(w.seals.length, PENDING_TRIES + 1);
  assert.ok(w.slept.every((ms) => ms === 5000));
});

void test("grant-stale re-verifies once and calls with the fresh seal", async () => {
  for (const e of [stale(), new GrantStale("stale")]) {
    const w = world([e]);
    assert.deepEqual(await withGrant(w.deps, w.call), {
      value: "ok:fresh",
      seal: "fresh",
    });
    assert.deepEqual([w.seals, w.verifies()], [["first", "fresh"], 1]);
  }
});

void test("a second grant-stale is the refusal: never a loop", async () => {
  const w = world([stale(), stale(), stale()]);
  await assert.rejects(withGrant(w.deps, w.call), HttpError);
  assert.deepEqual([w.seals, w.verifies()], [["first", "fresh"], 1]);
});

void test("grant-stale that auth now refuses stands as it is", async () => {
  const w = world([stale()], null);
  await assert.rejects(withGrant(w.deps, w.call), HttpError);
  assert.deepEqual([w.seals, w.verifies()], [["first"], 1]);
});

void test("other refusals pass through untouched", async () => {
  const w = world([new HttpError({ status: 403, message: "no" })]);
  await assert.rejects(withGrant(w.deps, w.call), (e: unknown) => {
    assert.ok(e instanceof HttpError);
    assert.equal(e.status, 403);
    return true;
  });
  assert.deepEqual([w.seals, w.slept, w.verifies()], [["first"], [], 0]);
});

void test("however the refusals come, at most 1 + PENDING_TRIES + 1 calls and one verify", async () => {
  const w = world([pending(1), stale(), pending(1), pending(1), stale()]);
  await assert.rejects(withGrant(w.deps, w.call));
  assert.ok(w.seals.length <= PENDING_TRIES + 2);
  assert.equal(w.verifies(), 1);
});
