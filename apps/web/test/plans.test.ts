// /pricing says "free today" only for a plan that costs nothing, however its operator wrote the price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { costsNothing, onlyFree } from "../src/lib/plans.ts";

void test("a price that costs nothing, as auth or an operator writes it", () => {
  for (const p of ["Free", "free", "$0", "$0.00", "€0", "0", "0 €", " $0 "])
    assert.ok(costsNothing(p), p);
  for (const p of ["$10", "$0.50", "$10 a month", "Contact us", "", "$100"])
    assert.ok(!costsNothing(p), p);
  assert.ok(!costsNothing(null));
});

void test("onlyFree: exactly one plan, and it costs nothing", () => {
  const plan = (price: string | null) => ({
    id: "x",
    label: "X",
    price,
    description: null,
    limits: { ciMinutes: 2000, storage: 5e9, repositories: null, agents: null },
  });
  assert.equal(onlyFree([plan("$0")])?.id, "x");
  assert.equal(onlyFree([plan("$5")]), undefined);
  assert.equal(onlyFree([plan("$0"), plan("$5")]), undefined);
  assert.equal(onlyFree(null), undefined);
});
