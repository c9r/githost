// views.yaml (apps/gateway/src/repo/views-file.ts): reading it loosely, and each write the view
// menu makes, keeping the file's comments and refusing a save whose view changed meanwhile.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseViews,
  slugOf,
  writeViews,
  type SavedView,
} from "../../gateway/src/repo/views-file.ts";

const FILE = `# Our views. Agents: keep "My work" first.
views:
  - name: My work
    layout: table
    query: is:open assignee:@me
    sort: due
  # Triage happens on Mondays.
  - name: Bug triage
    layout: table
    query: is:open label:bug no:assignee
  - name: Roadmap
    layout: roadmap
    query: has:due
    zoom: quarter
`;
const ok = (w: ReturnType<typeof writeViews>) => {
  if ("refused" in w) assert.fail(w.refused);
  return w;
};
const settings = (v: SavedView) => {
  const { name: _n, slug: _s, ...rest } = v;
  return rest;
};

void test("reads views in order, with defaults for what's left out", () => {
  const f = parseViews(FILE);
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(
    f.views.map((v) => [v.name, v.slug, v.layout]),
    [
      ["My work", "my-work", "table"],
      ["Bug triage", "bug-triage", "table"],
      ["Roadmap", "roadmap", "roadmap"],
    ],
  );
  assert.equal(f.views[2]!.zoom, "quarter");
  assert.deepEqual(parseViews("- name: Board\n").views[0], {
    name: "Board",
    slug: "board",
    layout: "board",
    query: "",
  });
});

void test("reads loosely: a bad entry or layout is a warning, never an error", () => {
  const f = parseViews(
    "views:\n  - name: A\n    layout: kanban\n  - query: is:open\n  - name: a\n  - 7\n",
  );
  assert.deepEqual(
    f.views.map((v) => [v.name, v.layout]),
    [
      ["A", "board"],
      ["a", "board"],
    ],
  );
  assert.equal(f.warnings.length, 4);
  assert.match(
    parseViews("views: [\n").warnings[0]!,
    /doesn't read as YAML at line/,
  );
  assert.deepEqual(parseViews(""), { views: [], warnings: [] });
});

void test("a slug is the name, lowercased, with runs of anything else a dash", () => {
  assert.equal(slugOf("Bug triage 🐛"), "bug-triage");
  assert.equal(slugOf("Équipe — à faire"), "equipe-a-faire");
  assert.equal(slugOf("🐛"), "view");
});

void test("save replaces one entry and keeps the file's comments", () => {
  const before = parseViews(FILE).views[1]!;
  const w = ok(
    writeViews(FILE, {
      op: "save",
      name: "Bug triage",
      was: settings(before),
      view: {
        ...settings(before),
        query: "is:open label:bug",
        group: "assignee",
      },
    }),
  );
  assert.equal(w.message, "Save view: Bug triage");
  assert.match(w.text, /# Our views\. Agents/);
  assert.match(w.text, /# Triage happens on Mondays\./);
  const after = parseViews(w.text).views;
  assert.equal(after[1]!.query, "is:open label:bug");
  assert.equal(after[1]!.group, "assignee");
  assert.equal(after[0]!.sort, "due");
});

void test("save refuses when that view changed since it was read, and merges when another did", () => {
  const read = parseViews(FILE).views;
  const theirs = ok(
    writeViews(FILE, {
      op: "save",
      name: "My work",
      was: settings(read[0]!),
      view: { ...settings(read[0]!), sort: "updated" },
    }),
  ).text;
  // Mine, against the older read, of a different view: applies to their newer file.
  const mine = ok(
    writeViews(theirs, {
      op: "save",
      name: "Bug triage",
      was: settings(read[1]!),
      view: { ...settings(read[1]!), query: "label:bug" },
    }),
  );
  const both = parseViews(mine.text).views;
  assert.equal(both[0]!.sort, "updated");
  assert.equal(both[1]!.query, "label:bug");
  // Mine, against the older read, of the view they changed: refused.
  const clash = writeViews(theirs, {
    op: "save",
    name: "My work",
    was: settings(read[0]!),
    view: { ...settings(read[0]!), query: "" },
  });
  assert.deepEqual(clash, {
    refused: "My work was changed by someone else since you opened it.",
    kind: "conflict",
  });
});

void test("add names first, refuses a taken name, and goes after the view it came from", () => {
  const w = ok(
    writeViews(FILE, {
      op: "add",
      view: {
        name: "  Done  this week ",
        layout: "board",
        query: "is:closed updated:>@today-7d",
      },
      after: "My work",
    }),
  );
  assert.equal(w.message, "Add view: Done this week");
  assert.equal(w.slug, "done-this-week");
  assert.deepEqual(
    parseViews(w.text).views.map((v) => v.name),
    ["My work", "Done this week", "Bug triage", "Roadmap"],
  );
  assert.deepEqual(
    writeViews(FILE, {
      op: "add",
      view: { name: "bug  TRIAGE", layout: "board", query: "" },
      after: null,
    }),
    { refused: "There's a view named bug TRIAGE already.", kind: "invalid" },
  );
  assert.deepEqual(
    writeViews(FILE, {
      op: "add",
      view: { name: " ", layout: "board", query: "" },
      after: null,
    }),
    { refused: "Give the view a name.", kind: "invalid" },
  );
});

void test("add with no file starts one, keeping the views it inherited", () => {
  const inherited = parseViews(FILE).views.slice(0, 1);
  const w = ok(
    writeViews(
      null,
      {
        op: "add",
        view: { name: "Billing", layout: "board", query: "project:billing" },
        after: null,
      },
      inherited,
    ),
  );
  assert.match(w.text, /^# The tabs on this project's Projects page/);
  assert.deepEqual(
    parseViews(w.text).views.map((v) => v.name),
    ["My work", "Billing"],
  );
});

void test("rename, move and delete, each refusing what can't be", () => {
  const r = ok(
    writeViews(FILE, { op: "rename", name: "Roadmap", to: "This quarter" }),
  );
  assert.equal(r.message, "Rename view: Roadmap to This quarter");
  assert.equal(parseViews(r.text).views[2]!.name, "This quarter");
  assert.equal(
    "refused" in
      writeViews(FILE, { op: "rename", name: "Roadmap", to: "my work" }),
    true,
  );
  const m = ok(writeViews(FILE, { op: "move", name: "Roadmap", by: -1 }));
  assert.deepEqual(
    parseViews(m.text).views.map((v) => v.name),
    ["My work", "Roadmap", "Bug triage"],
  );
  assert.deepEqual(writeViews(FILE, { op: "move", name: "My work", by: -1 }), {
    refused: "My work is already first.",
    kind: "invalid",
  });
  const d = ok(writeViews(FILE, { op: "delete", name: "My work" }));
  assert.equal(d.slug, "bug-triage");
  assert.deepEqual(
    parseViews(d.text).views.map((v) => v.name),
    ["Bug triage", "Roadmap"],
  );
  assert.equal(
    "refused" in
      writeViews("views:\n  - name: Only\n", { op: "delete", name: "Only" }),
    true,
  );
  assert.deepEqual(writeViews(FILE, { op: "delete", name: "Nope" }), {
    refused:
      "Nope isn't in views.yaml now: someone renamed or deleted it since you looked.",
    kind: "conflict",
  });
});

void test("an entry that doesn't read keeps its place through a write", () => {
  const text = "views:\n  - name: A\n  - query: orphan\n  - name: B\n";
  const m = ok(writeViews(text, { op: "move", name: "B", by: -1 }));
  assert.deepEqual(
    parseViews(m.text).views.map((v) => v.name),
    ["B", "A"],
  );
  assert.match(m.text, /orphan/);
});
