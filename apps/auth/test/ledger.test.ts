// A budget's ledger, added up (src/budget/ledger.ts): what's left is the sum of its entries, and
// everything a page says of it is worked out from the same ones.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Budget from "../src/budget/budget.ts";
import * as Ledger from "../src/budget/ledger.ts";

const SELF = 1_099_511_627_777;
const CHILD = SELF + 1;
const OTHER = SELF + 2;
const MONA = 7;

let seq = 0;
/** An entry a moment after the last, so they're in order. */
const money = (
  kind: "open" | "transfer" | "close",
  microUsd: number,
  rest: Partial<Parameters<typeof Ledger.moneyEntry>[0]> = {},
): Ledger.Entry => {
  seq += 1;
  return Ledger.moneyEntry({
    id: "m" + String(seq),
    kind,
    at: seq * 1000,
    microUsd,
    agentId: SELF,
    ...rest,
  });
};

const spend = (
  microUsd: number,
  rest: Partial<Ledger.Entry> = {},
): Ledger.Entry => {
  seq += 1;
  return {
    ...Ledger.moneyEntry({
      id: "s" + String(seq),
      kind: "open",
      at: seq * 1000,
      microUsd: -microUsd,
      agentId: SELF,
    }),
    kind: "spend",
    session: "s1",
    model: "claude-opus-5-5",
    ...rest,
  };
};

const added = (...entries: readonly Ledger.Entry[]): Ledger.Books => {
  const books = Ledger.newBooks(SELF);
  for (const e of entries) Ledger.add(books, e);
  return books;
};

const numbers = (state: Budget.State): (number | null)[] => [
  state.budget,
  state.spent,
  state.allotted,
];

void describe("a ledger", () => {
  void it("has no limit until money comes in, and counts what's spent all the same", () => {
    const books = added(spend(5));
    assert.deepEqual(numbers(Ledger.stateOf(books)), [null, 5, 0]);
    assert.equal(Ledger.leftOf(books), null);
    assert.equal(Ledger.spentAt(books), null);
  });

  void it("is spent when nothing is left, and isn't once something is", () => {
    const books = added(money("open", 10), spend(4), spend(6));
    assert.equal(Ledger.leftOf(books), 0);
    const since = Ledger.spentAt(books);
    assert.equal(since, seq * 1000);
    // Since when stays as it is while it's spent.
    Ledger.add(books, spend(1));
    assert.equal(Ledger.spentAt(books), since);
    Ledger.add(books, money("transfer", 5));
    assert.equal(Ledger.spentAt(books), null);
    assert.equal(Ledger.leftOf(books), 4);
  });

  void it("keeps left equal to budget less spent less handed on, whatever happens to it", () => {
    const child = { agentId: CHILD, otherId: CHILD };
    const entries = [
      money("open", 100),
      spend(10),
      money("open", -40, child),
      spend(5, { agentId: OTHER }),
      money("transfer", -10, child),
      money("transfer", 15, child),
      money("transfer", -20),
      // It comes back with less than it was given: 15 of its 35 were spent.
      money("close", 20, child),
      money("open", -5, child),
      // And with more: somebody else gave it some.
      money("close", 9, child),
      money("transfer", 1),
    ];
    const books = Ledger.newBooks(SELF);
    for (const e of entries) {
      Ledger.add(books, e);
      const { budget, spent, allotted } = Ledger.stateOf(books);
      assert.equal((budget ?? 0) - spent - allotted, Ledger.leftOf(books));
    }
    assert.deepEqual(numbers(Ledger.stateOf(books)), [81, 26, 0]);
  });

  void it("says what each agent used, by goal, rule, session, day and model", () => {
    const books = added(
      spend(10, { goal: "mona/notes#7", output: 3 }),
      spend(5, { goal: "mona/notes#7", output: 2 }),
      spend(1, { agentId: CHILD, goal: "mona/notes#7" }),
      spend(2, { model: "claude-haiku-5-5" }),
    );
    assert.deepEqual(
      Ledger.usedBy(books, SELF).map((u) => [u.goal, u.microUsd, u.output]),
      [
        ["mona/notes#7", 15, 5],
        [null, 2, 0],
      ],
    );
    assert.equal(Ledger.usedBy(books, CHILD).length, 1);
  });

  void it("tells whose money it is, and takes people's first, then the newest agent's", () => {
    const books = added(
      money("open", 50, { otherId: CHILD, byId: CHILD }),
      money("transfer", 10, { byId: MONA }),
      money("transfer", 30, { otherId: OTHER, byId: OTHER }),
      money("transfer", -5, { otherId: CHILD, byId: MONA }),
    );
    const parts = Ledger.partsOf(books);
    assert.deepEqual(
      parts.map((p) => [p.from, p.by, p.microUsd]),
      [
        [CHILD, CHILD, 45],
        [null, null, 10],
        [OTHER, OTHER, 30],
      ],
    );
    const taken = (
      amount: number,
      may: (part: Ledger.Part) => boolean = () => true,
    ) => Ledger.take(parts, amount, may).map((t) => [t.part.from, t.microUsd]);
    assert.deepEqual(taken(50), [
      [null, 10],
      [OTHER, 30],
      [CHILD, 10],
    ]);
    assert.deepEqual(
      taken(1000, (p) => p.from === CHILD),
      [[CHILD, 45]],
    );
  });

  void it("reads as lines: each movement of money, and a session's day of spending in one", () => {
    const books = added(
      money("open", 100, { byId: MONA }),
      spend(10),
      money("open", -40, { agentId: CHILD, otherId: CHILD, byId: SELF }),
      spend(5, { session: "s2" }),
      spend(7),
      money("transfer", -20, { byId: MONA }),
    );
    const lines = Ledger.linesOf(books);
    assert.deepEqual(
      lines.map((l) => [l.kind, l.amount, l.session, l.other]),
      [
        ["set", 100, null, null],
        ["allot", 40, null, CHILD],
        ["spend", 5, "s2", null],
        ["spend", 17, "s1", null],
        ["set", 80, null, null],
      ],
    );
    // The last line is the budget as it stands.
    assert.deepEqual(
      [lines.at(-1)?.budget, lines.at(-1)?.spent, lines.at(-1)?.allotted],
      numbers(Ledger.stateOf(books)),
    );
  });

  void it("is said to run low once, until money comes in that leaves it no longer low", () => {
    const books = added(money("open", 100), spend(90));
    const first = books.eased.soon;
    assert.equal(first, books.fundedAt);
    Ledger.add(books, money("transfer", 1));
    assert.equal(books.eased.soon, first);
    assert.notEqual(books.fundedAt, first);
    Ledger.add(books, money("transfer", 500));
    assert.equal(books.eased.soon, books.fundedAt);
  });
});
