// A file board drawn as a Project (record-grid.ts): a small repository's issue files, schema and
// views.yaml through the translation and the Projects' own pure grid, read back as the old board drew
// them: columns by state in the schema's order with the closed one last, a state the schema doesn't list
// still a column, lanes by assignee, a sort by due, the schema's sums, the column limits, and the items in
// rank order. An issue file without a number yet isn't an item.
import { describe, expect, it } from "vitest";
import { grid } from "../src/projects/projects-grid.ts";
import type * as Projects from "../src/projects/projects.ts";
import * as RecordGrid from "../src/record/record-grid.ts";
import {
  parseViews,
  writeViews,
  type ViewOp,
} from "../src/record/record-views-file.ts";
import type { ColumnLook } from "../src/record/record-schema.ts";

const look = (
  limit: number | null,
  color: string | null = null,
): ColumnLook => ({ color, description: null, limit });

const file = (
  n: number | null,
  title: string,
  state: string | null,
  more: Partial<RecordGrid.FileFacts> = {},
): RecordGrid.FileFacts => ({
  path: `projects/billing/issues/${title.toLowerCase().replace(/\W+/g, "-")}.md`,
  project: "projects/billing",
  number: n,
  title,
  state,
  rank: null,
  assignees: [],
  labels: [],
  changedAt: 1_000,
  start: null,
  due: null,
  numbers: {},
  parent: null,
  children: null,
  ...more,
});

const INPUT: RecordGrid.FileBoardInput = {
  repoId: 7,
  owner: "geo",
  ownerId: 3,
  ownerType: "Organization",
  repo: "orbit",
  project: "projects/billing",
  schema: {
    values: ["todo", "doing", "done"],
    closed: "done",
    looks: new Map([["doing", look(2, "yellow")]]),
    sums: ["estimate"],
  },
  views: [
    {
      name: "By person",
      slug: "by-person",
      layout: "board",
      query: "",
      group: "assignee",
    },
    {
      name: "Due soon",
      slug: "due-soon",
      layout: "table",
      query: "is:open",
      sort: "-due",
      fields: ["state", "due", "estimate"],
    },
  ],
  files: [
    file(11, "Invoice export", "todo", {
      rank: "b",
      assignees: ["ines"],
      numbers: { estimate: 3 },
      due: "2027-01-20",
    }),
    file(12, "Rate limits", "doing", {
      rank: "a",
      assignees: ["pat"],
      numbers: { estimate: 5 },
      due: "2027-01-05",
    }),
    file(13, "Old ledger", "done", {
      assignees: ["ines"],
      numbers: { estimate: 2 },
    }),
    file(14, "Waiting on legal", "blocked", { assignees: ["ines"] }),
    file(null, "Not numbered yet", "todo"),
  ],
  now: 2_000,
};

const fields = RecordGrid.fieldsOf(INPUT);
const items = RecordGrid.itemsOf(INPUT);
const views = RecordGrid.viewsOf(INPUT);

const drawn = (view: Projects.ViewVal): Projects.Grid =>
  grid({
    project: RecordGrid.projectOf(INPUT),
    fields,
    view,
    query: {
      layout: null,
      filter: null,
      sortBy: null,
      groupBy: null,
      verticalGroupBy: null,
      perCell: 25,
      visibleFields: null,
      page: { groups: { after: null } },
      slice: null,
      sliceBy: null,
      fieldSums: null,
    },
    items,
    callerLogin: "ines",
    now: INPUT.now,
    role: "write",
    views,
  });

describe("a file board as a Project", () => {
  it("makes an item of each numbered issue file, in rank order, its number its id", () => {
    expect(items.map((i) => i.itemId)).toEqual([12, 11, 13, 14]);
  });

  it("has Status options in the schema's order, the closed one last, then a state it doesn't list", () => {
    const status = fields.find((f) => f.fieldId === RecordGrid.FIELD.status);
    expect(status?.options.map((o) => o.id)).toEqual([
      "todo",
      "doing",
      "done",
      "blocked",
    ]);
    expect(status?.options.find((o) => o.id === "doing")?.color).toBe("YELLOW");
  });

  it("draws a board's columns by state with their counts, lanes by assignee, and the schema's limit", () => {
    const g = drawn(views[0]!);
    // As on a Project's board, "No Status" comes first, here empty.
    expect(g.columns.map((c) => [c.name, c.count])).toEqual([
      ["No Status", 0],
      ["todo", 1],
      ["doing", 1],
      ["done", 1],
      ["blocked", 1],
    ]);
    expect(g.columns.find((c) => c.name === "doing")?.limit).toBe(2);
    expect(g.groups.map((x) => x.name).sort()).toEqual(["ines", "pat"]);
  });

  it("draws a table filtered, sorted by due descending, with the summed field among its columns", () => {
    const view = views[1]!;
    expect(view.visibleFields).toEqual([
      RecordGrid.FIELD.title,
      RecordGrid.FIELD.status,
      RecordGrid.FIELD.due,
      RecordGrid.sumFieldId("estimate"),
    ]);
    const rows = drawn(view).groups.flatMap((x) =>
      x.cells.flatMap((c) => c.rows),
    );
    expect(rows.map((r) => r.number)).toEqual([11, 12, 14]);
  });

  it("names the repository's folder as the board's, and keeps a summed key's id when another is added", () => {
    expect(RecordGrid.projectOf(INPUT).folder).toBe("7:projects/billing");
    const more = RecordGrid.fieldsOf({
      ...INPUT,
      schema: { ...INPUT.schema, sums: ["points", "estimate"] },
    });
    expect(more.find((f) => f.name === "estimate")?.fieldId).toBe(
      RecordGrid.sumFieldId("estimate"),
    );
  });
});

describe("a view's own settings in views.yaml", () => {
  const text =
    "# Ours.\nviews:\n  - name: By project\n    columns: project\n    slice: label\n    sums: [count]\n    sort: -due, title\n    # Kept.\n    theirs: 1\n  - name: Plan\n    layout: roadmap\n    start: due\n    markers: [milestone, start]\n";
  const read = (t: string) =>
    RecordGrid.viewsOf({ ...INPUT, views: parseViews(t).views });

  it("are the Project's: columns, slice, sums, two sorts, a roadmap's fields and markers", () => {
    const { project, labels, title, start, due } = RecordGrid.FIELD;
    const [board, plan] = read(text);
    expect(board).toMatchObject({
      verticalGroupBy: [project],
      sliceBy: labels,
      fieldSums: { fields: [], count: true },
      sortBy: [
        { fieldId: due, direction: "desc" },
        { fieldId: title, direction: "asc" },
      ],
    });
    expect(plan?.roadmap).toMatchObject({
      startField: due,
      targetField: due,
      markers: [{ kind: "milestone" }, { kind: "date", fieldId: start }],
    });
  });

  it("are saved in place, and a tab goes after any other, the comments with it", () => {
    const [was] = parseViews(text).views;
    if (was === undefined) throw new Error("no view");
    const { name, slug: _, ...settings } = was;
    const { slice: _slice, ...unsliced } = settings;
    const saved = writeViews(text, {
      op: "save",
      name,
      was: settings,
      view: { ...unsliced, sums: [] },
    });
    if ("refused" in saved) throw new Error(saved.refused);
    expect(saved.text).toContain("# Kept.\n    theirs: 1");
    expect(read(saved.text)[0]).toMatchObject({
      sliceBy: null,
      fieldSums: { fields: [], count: false },
    });
    const names = (change: ViewOp) => {
      const w = writeViews(text, change);
      return "refused" in w
        ? w.kind
        : parseViews(w.text).views.map((v) => v.name);
    };
    expect(names({ op: "place", name: "Plan", after: null })).toEqual([
      "Plan",
      "By project",
    ]);
    expect(names({ op: "place", name: "By project", after: "Plan" })).toEqual([
      "Plan",
      "By project",
    ]);
    expect(names({ op: "place", name: "Plan", after: "Gone" })).toBe(
      "conflict",
    );
    expect(names({ op: "place", name: "Plan", after: "Plan" })).toBe("invalid");
  });
});

it("a closed state without a color is told from the open ones", () => {
  const plain = { ...INPUT, schema: { ...INPUT.schema, looks: new Map() } };
  const colors = RecordGrid.fieldsOf(plain)
    .find((f) => f.fieldId === RecordGrid.FIELD.status)
    ?.options.map((o) => [o.name, o.color]);
  expect(colors).toContainEqual(["done", "PURPLE"]);
  expect(colors).toContainEqual(["todo", "GRAY"]);
});
