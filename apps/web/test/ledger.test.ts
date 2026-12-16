// An agent's ledger as its page reads it: a set says which way it moved the budget and to what, as it
// was set; a child's return says what the child spent of what it was given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ledgerChange, type LedgerEntry } from "../src/lib/ledger.ts";
import { usdDown } from "../src/lib/money.ts";

const row = (e: Partial<LedgerEntry>): LedgerEntry => ({
  id: "1",
  at: 0,
  kind: "set",
  amount: 0,
  by: "ines",
  session: null,
  agent: null,
  tokens: null,
  budget: null,
  spent: 0,
  allotted: 0,
  before: null,
  ...e,
});

void test("a set is lowered or raised to a number, as it was set, by how much", () => {
  const was = { budget: 3, spent: 1, allotted: 0 };
  assert.deepEqual(
    ledgerChange(row({ amount: 2, budget: 2, spent: 1, before: was })).set,
    {
      verb: "Lowered to",
      to: "$2.00",
      delta: -1,
    },
  );
  assert.deepEqual(
    ledgerChange(row({ amount: 3.2, budget: 3.2, before: was })).set?.verb,
    "Raised to",
  );
  assert.equal(
    ledgerChange(row({ amount: 0.097, budget: 0.097, before: was })).set?.to,
    "$0.097",
  );
});

void test("the first set, or one whose row before isn't kept, is set to a number and moves nothing known", () => {
  assert.deepEqual(ledgerChange(row({ amount: 5, budget: 5 })).set, {
    verb: "Budget set to",
    to: "$5.00",
    delta: null,
  });
});

void test("a child's return says what it spent of what it was given; the amount is what came back", () => {
  const back = row({
    kind: "returned",
    amount: 1.5,
    agent: "mona/worker",
    spent: 0.5,
    allotted: 1,
    before: { budget: 5, spent: 0, allotted: 4 },
  });
  assert.deepEqual(ledgerChange(back), { set: null, spent: 0.5 });
  assert.deepEqual(
    ledgerChange({
      ...back,
      spent: 0,
      before: { budget: 5, spent: 0, allotted: 3 },
    }),
    { set: null, spent: null },
  );
});

void test("spent and left round down, never up", () => {
  assert.equal(usdDown(0.0999), "$0.09");
  assert.equal(usdDown(0.1), "$0.10");
  assert.equal(usdDown(0.29), "$0.29");
});
