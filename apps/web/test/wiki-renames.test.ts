import assert from "node:assert/strict";
import { test } from "node:test";
import { WikiIndex } from "../src/lib/wiki.ts";
import {
  addRename,
  nowCalled,
  onceCalled,
  RENAMED,
  renamesOf,
} from "../src/lib/wiki-renames.ts";

const after = (...moves: [string, string][]): string =>
  moves.reduce((text, [from, to]) => addRename(text, from, to), "");

void test("a rename is one line, read back as it was written", () => {
  const text = after(["Tile-cache", "Cache"], ["Plan", "Road-Map"]);
  assert.match(text, /^- Tile cache is now \[\[Cache\]\]$/m);
  assert.deepEqual(renamesOf(`${text}\nA line someone wrote.\n`), [
    { from: "Tile-cache", to: "Cache" },
    { from: "Plan", to: "Road-Map" },
  ]);
});

void test("an old name leads through every rename to the page as it's called now", () => {
  const list = renamesOf(after(["A", "B"], ["X", "Y"], ["B", "C"]));
  const find = (n: string) => (["C", "Y"].includes(n) ? n : undefined);
  assert.equal(nowCalled("A", list, find), "C");
  assert.equal(nowCalled("a", list, find), "C");
  assert.equal(nowCalled("Other", list, find), undefined);
  // Renamed and then deleted: nowhere to lead.
  assert.equal(
    nowCalled("X", list, () => undefined),
    undefined,
  );
  assert.equal(onceCalled("C", list), "B");
  assert.equal(onceCalled("A", list), undefined);
});

void test("a name used again leads where its last page went, and going back and forth ends", () => {
  const list = renamesOf(after(["A", "B"], ["A", "C"], ["B", "A"], ["A", "B"]));
  const find = (n: string) => n;
  assert.equal(nowCalled("A", list, find), "B");
  assert.equal(nowCalled("B", list, find), undefined);
});

void test("the file of old names is no page", () => {
  assert.deepEqual(new WikiIndex(["Home.md", RENAMED]).names, ["Home"]);
});
