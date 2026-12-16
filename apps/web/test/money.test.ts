// Money as a person reads it on an agent's page: cents, the same in the header, the Budget card and
// the ledger; the ledger's exact figure kept for its title.
import assert from "node:assert/strict";
import { test } from "node:test";
import { usd, usdExact, usdRow } from "../src/lib/money.ts";

void test("cents, never four places", () => {
  assert.equal(usd(1.8791), "$1.88");
  assert.equal(usd(0.9164), "$0.92");
  assert.equal(usd(20), "$20.00");
});

void test("a ledger row too small for cents says so, and its title keeps the exact figure", () => {
  assert.equal(usdRow(0.0031), "<$0.01");
  assert.equal(usdRow(0), "$0.00");
  assert.equal(usdRow(0.9164), "$0.92");
  assert.equal(usdExact(0.9164), "$0.9164");
});
