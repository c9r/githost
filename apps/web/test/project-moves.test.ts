// A Project view's writes as forms (lib/projects/moves.ts): a heading's key as the value a write
// sets and back, a posted form read, and the outcome its redirect carries, Undo included.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayName,
  itemRefOf,
  keyOfValue,
  outcomeOf,
  outcomeParam,
  valueOfKey,
  writeFormOf,
  type Outcome,
} from "../src/lib/projects/moves.ts";

const form = (pairs: [string, string][]): FormData => {
  const f = new FormData();
  for (const [k, v] of pairs) f.append(k, v);
  return f;
};

void test("a key is the value a write sets, and a before value is its key again", () => {
  assert.deepEqual(valueOfKey("none"), null);
  assert.deepEqual(valueOfKey("f75ad846"), { raw: "f75ad846" });
  assert.deepEqual(valueOfKey("t:a: b"), { text: "a: b" });
  assert.deepEqual(valueOfKey("n:3.5"), { number: 3.5 });
  assert.deepEqual(valueOfKey("d:2027-01-04"), { date: "2027-01-04" });
  // From the issue itself: no Project write sets them.
  for (const k of [
    "u:7",
    "l:bug",
    "r:12",
    "m:v1",
    "y:Bug",
    "p:12#3",
    "all",
    "n:x",
  ])
    assert.equal(valueOfKey(k), undefined, k);
  // What a write's `before` holds, as Undo's form carries it: the same value again (an option's or
  // an iteration's id read by the field's kind).
  assert.deepEqual(valueOfKey(keyOfValue(null)), null);
  assert.deepEqual(valueOfKey(keyOfValue({ optionId: "ab12cd34" })), {
    raw: "ab12cd34",
  });
  assert.deepEqual(valueOfKey(keyOfValue({ iterationId: "0011aabb" })), {
    raw: "0011aabb",
  });
  assert.deepEqual(valueOfKey(keyOfValue({ text: "x:y" })), { text: "x:y" });
  assert.deepEqual(valueOfKey(keyOfValue({ number: 2 })), { number: 2 });
  assert.deepEqual(valueOfKey(keyOfValue({ date: "2027-01-04" })), {
    date: "2027-01-04",
  });
});

void test("op=move reads its place and values; one that says nowhere is refused", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "move"],
        ["item", "4"],
        ["expect", "1700"],
        ["field", "2"],
        ["after", ""],
      ]),
    ),
    {
      op: "move",
      item: 4,
      expect: 1700,
      place: { at: "top" },
      values: [],
      field: 2,
      undo: false,
      again: false,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "move"],
        ["item", "4"],
        ["field", "2"],
        ["to", "ab12cd34"],
        ["laneField", "5"],
        ["lane", "t:x"],
      ]),
    ),
    {
      op: "move",
      item: 4,
      expect: undefined,
      place: undefined,
      values: [
        { fieldId: 2, key: "ab12cd34" },
        { fieldId: 5, key: "t:x" },
      ],
      field: 2,
      undo: false,
      again: false,
    },
  );
  const bottom = writeFormOf(
    form([
      ["op", "move"],
      ["item", "4"],
      ["bottom", "9"],
    ]),
  );
  assert.ok(
    "op" in bottom && bottom.op === "move" && bottom.place?.at === "bottom",
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["field", "2"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["after", "x"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["expect", "soon"],
          ["after", ""],
        ]),
      ),
  );
});

void test("op=set reads roadmap-ux's value:<fieldId> fields; op=add needs a title", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "set"],
        ["item", "4"],
        ["expect", "9"],
        ["value:2", ""],
        ["value:3", "2027-01-04"],
      ]),
    ),
    {
      op: "set",
      item: 4,
      expect: 9,
      values: [
        { fieldId: 2, raw: null },
        { fieldId: 3, raw: "2027-01-04" },
      ],
      again: false,
    },
  );
  // clear=1 clears every field the form names.
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "set"],
        ["item", "4"],
        ["value:2", "2027-01-04"],
        ["value:3", "2027-02-01"],
        ["clear", "1"],
      ]),
    ),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [
        { fieldId: 2, raw: null },
        { fieldId: 3, raw: null },
      ],
      again: false,
    },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "set"],
          ["item", "4"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "set"],
          ["item", "4"],
          ["value:x", "1"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add"],
          ["title", "  "],
        ]),
      ),
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", " Draft "],
        ["field", "2"],
        ["v", "2:ab12cd34"],
      ]),
    ),
    {
      op: "add",
      what: { draft: "Draft" },
      values: [{ fieldId: 2, key: "ab12cd34" }],
      field: 2,
    },
  );
});

void test("an outcome survives its redirect's address, Undo and all", () => {
  const o: Outcome = {
    kind: "moved",
    item: 4,
    said: "Moved “A & B” to Done.",
    undo: {
      after: null,
      expect: 1700,
      values: [{ fieldId: 2, key: "t:a=b&c" }],
    },
  };
  const q = new URLSearchParams({ done: outcomeParam(o) });
  assert.deepEqual(outcomeOf(new URLSearchParams(q.toString())), o);
  assert.equal(outcomeOf(new URLSearchParams("done=Saved")), undefined);
  assert.equal(outcomeOf(new URLSearchParams("")), undefined);
});

void test("a write sent again after a lost answer is read as one, and its outcome survives the address", () => {
  const read = writeFormOf(
    form([
      ["op", "move"],
      ["item", "4"],
      ["expect", "1700"],
      ["after", ""],
      ["again", "1"],
    ]),
  );
  assert.ok("op" in read && read.op === "move" && read.again);
  const o: Outcome = {
    kind: "stood",
    item: 4,
    said: "“A” was changed by your first try, or by someone else.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
});

void test("a view's write is read from its form, and a bad one says why", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-new"],
        ["layout", "roadmap"],
      ]),
    ),
    { op: "view-new", layout: "roadmap" },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-new"],
          ["layout", "gantt"],
        ]),
      ),
  );
  assert.deepEqual(writeFormOf(form([["op", "view-save"]])), {
    op: "view-save",
  });
  const move = (view: string, after: string) =>
    writeFormOf(
      form([
        ["op", "view-move"],
        ["view", view],
        ["after", after],
      ]),
    );
  assert.deepEqual(move("3", "1"), { op: "view-move", view: 3, after: 1 });
  assert.deepEqual(move("3", "0"), { op: "view-move", view: 3, after: null });
  for (const [view, after] of [
    ["0", "1"],
    ["3", ""],
    ["3", "3"],
    ["x", "1"],
  ])
    assert.ok("bad" in move(view ?? "", after ?? ""), `${view} ${after}`);
  assert.deepEqual(writeFormOf(form([["op", "view-delete"]])), {
    op: "view-delete",
  });
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-rename"],
        ["name", "  Triage "],
      ]),
    ),
    { op: "view-rename", name: "Triage" },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-copy"],
        ["name", "Mine, changed"],
        ["changes", "1"],
      ]),
    ),
    {
      op: "view-copy",
      name: "Mine, changed",
      changes: true,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-copy"],
        ["name", "Copy of Board"],
      ]),
    ),
    { op: "view-copy", name: "Copy of Board", changes: false },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-rename"],
          ["name", "   "],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-rename"],
          ["name", "x".repeat(257)],
        ]),
      ),
  );
  assert.ok("bad" in writeFormOf(form([["op", "view-move"]])));
});

void test("a view's outcome rides the address back", () => {
  const o: Outcome = {
    kind: "view",
    item: undefined,
    said: "Made “View 5”.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
});

void test("a roadmap's date fields are made together: a start and a target, or the one that's named", () => {
  const names = (...given: string[]) =>
    writeFormOf(
      form([
        ["op", "field"],
        ...given.map((n): [string, string] => ["name", n]),
      ]),
    );
  assert.deepEqual(names("Start date", " Target date "), {
    op: "field",
    names: ["Start date", "Target date"],
  });
  assert.deepEqual(names("", "Target date"), {
    op: "field",
    names: ["Target date"],
  });
  assert.deepEqual(names("", " "), { bad: "a field needs a name" });
  assert.deepEqual(names("Due", "due"), {
    bad: "the two fields need different names",
  });
  assert.ok("bad" in names("One", "Two", "Three"));
});

void test("Add item names an issue or pull request by owner/repo#n or its address, else it's a draft", () => {
  assert.deepEqual(itemRefOf("harbor/host#12"), {
    owner: "harbor",
    repo: "host",
    number: 12,
  });
  assert.deepEqual(itemRefOf("https://githost.ai/harbor/host/pull/7/files"), {
    owner: "harbor",
    repo: "host",
    number: 7,
  });
  assert.deepEqual(itemRefOf("http://127.0.0.1:8787/harbor/host.js/issues/3"), {
    owner: "harbor",
    repo: "host.js",
    number: 3,
  });
  assert.equal(itemRefOf("Fix #12 in the docs"), undefined);
  assert.equal(itemRefOf("#12"), undefined);
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", "harbor/host#4"],
      ]),
    ),
    {
      op: "add",
      what: { ref: { owner: "harbor", repo: "host", number: 4 } },
      values: [],
      field: undefined,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", "Write the pricing page"],
      ]),
    ),
    {
      op: "add",
      what: { draft: "Write the pricing page" },
      values: [],
      field: undefined,
    },
  );
});

void test("Add selected items names one repository and its numbers, each once, at most 50", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add-batch"],
        ["repo", "rhea/harbor"],
        ["n", "3"],
        ["n", "5"],
        ["n", "3"],
        ["v", "2:f75ad846"],
      ]),
    ),
    {
      op: "add-batch",
      owner: "rhea",
      repo: "harbor",
      numbers: [3, 5],
      values: [{ fieldId: 2, key: "f75ad846" }],
    },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "harbor"],
          ["n", "1"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "rhea/harbor"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "rhea/harbor"],
          ["n", "x"],
        ]),
      ),
  );
  const many = Array.from({ length: 51 }, (_, i): [string, string] => [
    "n",
    String(i + 1),
  ]);
  assert.ok(
    "bad" in
      writeFormOf(
        form([["op", "add-batch"], ["repo", "rhea/harbor"], ...many]),
      ),
  );
});

void test("a set names only what changed (was:<fieldId>), and a date reads as people say it", () => {
  const set = (pairs: [string, string][]) =>
    writeFormOf(form([["op", "set"], ["item", "4"], ...pairs]));
  // The popover posts Start unchanged and Target moved: only Target is set.
  assert.deepEqual(
    set([
      ["value:2", "2026-12-17"],
      ["was:2", "2026-12-17"],
      ["value:3", "2027-01-08"],
      ["was:3", "2027-01-04"],
    ]),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [{ fieldId: 3, raw: "2027-01-08" }],
      again: false,
    },
  );
  // Nothing changed: every value stays, so the write still says what it holds.
  assert.deepEqual(
    set([
      ["value:2", "2026-12-17"],
      ["was:2", "2026-12-17"],
    ]),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [{ fieldId: 2, raw: "2026-12-17" }],
      again: false,
    },
  );
  const now = new Date("2026-12-17T12:00:00Z");
  assert.equal(dayName("2026-12-17", now), "Dec 17");
  assert.equal(dayName("2027-01-04", now), "Jan 4, 2027");
});
