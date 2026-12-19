// A file board's view writes (lib/projects/file-board-views.ts): the address's changes as views.yaml
// names them, with every key the address doesn't change left as the file has it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FILE_FIELD } from "@githost/repo/record";
import type { SavedView } from "@githost/repo/record-views-file";
import {
  settingsWith,
  viewChange,
} from "../src/lib/projects/file-board-views.ts";
import { viewHref } from "../src/lib/projects/view-href.ts";

const SAVED: SavedView = {
  name: "By person",
  slug: "by-person",
  layout: "board",
  query: "is:open",
  group: "assignee",
  hide: ["due"],
  cardhide: ["labels"],
};
const ESTIMATE = {
  fieldId: 1234,
  name: "estimate",
  dataType: "NUMBER" as const,
  position: 9,
  options: [],
  iteration: null,
  createdAt: 0,
  updatedAt: 0,
};
const changes = (q: string) =>
  viewHref(new URL("https://h.test/a/b/projects/-/views/by-person" + q))
    .overrides;
const { status, title, due, project, labels } = FILE_FIELD;

void test("a save changes only what the address changes", () => {
  assert.deepEqual(settingsWith(SAVED, changes("?filter=label:bug"), []), {
    layout: "board",
    query: "label:bug",
    group: "assignee",
    hide: ["due"],
    cardhide: ["labels"],
  });
});

void test("fields are written by name, and the defaults are left out", () => {
  const q = `?layout=table&filter=&group=none&columns=${String(project)}&slice=${String(labels)}&sort=${String(due)}:desc,${String(title)}:asc&fields=${String(title)},${String(status)},1234&sums=count,1234`;
  assert.deepEqual(settingsWith(SAVED, changes(q), [ESTIMATE]), {
    layout: "table",
    query: "",
    columns: "project",
    slice: "label",
    sort: "-due, title",
    fields: ["state", "estimate"],
    sums: ["count", "estimate"],
    cardhide: ["labels"],
  });
  assert.equal(
    settingsWith(SAVED, changes(`?columns=${String(status)}`), []).columns,
    undefined,
  );
});

void test("a new view takes the first free name, and a tab goes after another by name", () => {
  const tabs = [
    { number: 1, name: "By person", layout: "board" as const },
    { number: 2, name: "View 3", layout: "table" as const },
  ];
  const made = viewChange(
    { op: "view-new", layout: "table" },
    SAVED,
    tabs,
    changes(""),
    [],
  );
  assert.deepEqual(typeof made === "string" ? made : made.op, {
    op: "add",
    view: { name: "View 4", layout: "table", query: "" },
    after: null,
  });
  const moved = viewChange(
    { op: "view-move", view: 1, after: 2 },
    SAVED,
    tabs,
    changes(""),
    [],
  );
  assert.deepEqual(typeof moved === "string" ? moved : moved.op, {
    op: "place",
    name: "By person",
    after: "View 3",
  });
  assert.equal(
    typeof viewChange(
      { op: "view-move", view: 9, after: null },
      SAVED,
      tabs,
      changes(""),
      [],
    ),
    "string",
  );
});

void test("hiding a column is the view's, and a limit isn't", () => {
  const set = (saved: SavedView, hidden: boolean) =>
    viewChange(
      {
        op: "view-column",
        fieldId: status,
        key: "done",
        name: "done",
        set: { hidden },
      },
      saved,
      [],
      changes("?filter=unsaved"),
      [],
    );
  const colhideOf = (c: ReturnType<typeof set>) =>
    typeof c !== "string" && c.op.op === "save"
      ? [c.op.view.query, c.op.view.colhide]
      : c;
  // The address's other changes stay unsaved.
  assert.deepEqual(colhideOf(set({ ...SAVED, colhide: ["none"] }, true)), [
    "is:open",
    ["none", "done"],
  ]);
  assert.deepEqual(
    colhideOf(set({ ...SAVED, colhide: ["none", "done"] }, false)),
    ["is:open", ["none"]],
  );
  assert.equal(
    typeof viewChange(
      {
        op: "view-column",
        fieldId: status,
        key: "done",
        name: "done",
        set: { limit: 2 },
      },
      SAVED,
      [],
      changes(""),
      [],
    ),
    "string",
  );
});
