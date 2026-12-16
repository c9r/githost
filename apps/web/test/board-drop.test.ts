// A drop (lib/board-order.ts `placeAt`): a card dragged into a column, right after a neighbor. It
// depends on the card and that neighbor only, so another card moving meanwhile doesn't refuse it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { placeAt } from "../src/lib/board-order.ts";

type Card = {
  path: string;
  project: string;
  title: string;
  column: string | null;
  rank: string | null;
  assignees: string[];
  labels: string[];
  updated: string;
  branch: string | null;
};
const card = (
  path: string,
  column: string | null,
  rank: string | null,
): Card => ({
  path,
  project: "",
  title: path.toUpperCase(),
  column,
  rank,
  assignees: [],
  labels: [],
  updated: "",
  branch: null,
});
const board = (cols: [string | null, Card[]][]) => ({
  project: "",
  column: "state",
  order: "rank",
  pending: false,
  built_from: null,
  description: null,
  columns: cols.map(([value, cards]) => ({
    value,
    count: cards.length,
    cards,
  })),
});
// Todo: a(1) b(2) c(3); Doing: d(1) e(2).
const b = () =>
  board([
    [
      "todo",
      [card("a", "todo", "1"), card("b", "todo", "2"), card("c", "todo", "3")],
    ],
    ["doing", [card("d", "doing", "1"), card("e", "doing", "2")]],
  ]) as never;

void test("a drop into another column lands right after the neighbor it was dropped after", () => {
  const r = placeAt(b(), "a", "doing", "d");
  assert.ok(!("refused" in r));
  assert.equal(r.column, "doing");
  assert.equal(r.rank, "1.5");
  assert.equal(r.after, "d");
  assert.equal(r.said, "Moved to Doing");
  assert.deepEqual(r.renumber, []);
});

void test("a drop at the top of a column goes before its first card", () => {
  const r = placeAt(b(), "c", "doing", null);
  assert.ok(!("refused" in r));
  assert.equal(r.rank, "0");
  assert.equal(r.after, null);
});

void test("a drop within its own column reorders it, said as up or down", () => {
  const down = placeAt(b(), "a", "todo", "b");
  assert.ok(!("refused" in down));
  assert.equal(down.rank, "2.5");
  assert.equal(down.said, "Moved down");
  const up = placeAt(b(), "c", "todo", "a");
  assert.ok(!("refused" in up));
  assert.equal(up.rank, "1.5");
  assert.equal(up.said, "Moved up");
  const top = placeAt(b(), "c", "todo", null);
  assert.ok(!("refused" in top));
  assert.equal(top.said, "Moved to the top of Todo");
});

void test("a drop where the card already is writes nothing", () => {
  assert.deepEqual(placeAt(b(), "b", "todo", "a"), { refused: "same" });
  assert.deepEqual(placeAt(b(), "a", "todo", null), { refused: "same" });
});

void test("a drop is refused only when its card or its neighbor changed", () => {
  // The neighbor it was dropped after has left that column since the page was drawn.
  assert.deepEqual(placeAt(b(), "a", "todo", "d"), { refused: "after" });
  assert.deepEqual(placeAt(b(), "zz", "doing", "d"), { refused: "card" });
  assert.deepEqual(placeAt(b(), "a", "review", null), { refused: "column" });
  // Another card moving elsewhere in the column (e out of Doing) doesn't matter.
  const moved = board([
    [
      "todo",
      [
        card("a", "todo", "1"),
        card("b", "todo", "2"),
        card("c", "todo", "3"),
        card("e", "todo", "4"),
      ],
    ],
    ["doing", [card("d", "doing", "1")]],
  ]) as never;
  const r = placeAt(moved, "a", "doing", "d");
  assert.ok(!("refused" in r));
  assert.equal(r.rank, "1.5");
});

void test("a card without a number dropped after an unnumbered one goes after the numbered ones", () => {
  const r = placeAt(
    board([
      [
        "todo",
        [
          card("a", "todo", "1"),
          card("x", "todo", null),
          card("y", "todo", null),
        ],
      ],
    ]),
    "y",
    "todo",
    "x",
  );
  assert.ok(!("refused" in r));
  assert.equal(r.rank, "2");
});
