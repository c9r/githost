// A view's groups, a page at a time (projects-grid.ts): every group is on some page however many
// there are, small groups share one, and "No <field>" is a group only when an item is in it.
import { describe, expect, it } from "vitest";
import { grid, roadmap } from "../src/projects/projects-grid.ts";
import type * as Projects from "../src/projects/projects.ts";

const EPIC = 2;
const STAGE = 3;
const PERSON = { id: 1, login: "maker", type: "User" } as const;

const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
  options: Projects.FieldVal["options"] = [],
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options,
  iteration: null,
  createdAt: 0,
  updatedAt: 0,
});

const FIELDS = [
  field(1, "Title", "TITLE"),
  field(EPIC, "Epic", "TEXT"),
  field(STAGE, "Stage", "SINGLE_SELECT", [
    { id: "o1", name: "Draft", color: "GRAY", description: "" },
    { id: "o2", name: "Shipped", color: "GREEN", description: "" },
  ]),
];

/** `groups` epics of `each` items, the epics' names padded so they sort by number. */
const itemsIn = (groups: number, each: number): Projects.ItemVal[] =>
  Array.from({ length: groups * each }, (_, n) => ({
    itemId: n + 1,
    content: {
      type: "DraftIssue",
      draft: { title: "Item " + String(n), body: "", assignees: [] },
    },
    creator: PERSON,
    position: n,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    values: [
      {
        fieldId: EPIC,
        kind: "text",
        text: "Epic " + String(Math.floor(n / each)).padStart(4, "0"),
      },
    ],
  }));

const unset = (i: Projects.ItemVal): Projects.ItemVal => ({ ...i, values: [] });

const VIEW: Projects.ViewVal = {
  viewId: 1,
  number: 1,
  name: "Plan",
  layout: "table",
  filter: null,
  visibleFields: [1],
  sortBy: [],
  groupBy: [EPIC],
  verticalGroupBy: [],
  sliceBy: null,
  fieldSums: { count: false, fields: [] },
  roadmap: {
    zoom: "month",
    startField: null,
    targetField: null,
    markers: [],
  },
  columns: { limits: {}, hidden: [] },
  position: 1,
  creator: PERSON,
  createdAt: 0,
  updatedAt: 0,
};

const inputOf = (
  items: readonly Projects.ItemVal[],
  after: string | null,
  groupBy: number = EPIC,
) => ({
  project: {} as Projects.ProjectVal,
  fields: FIELDS,
  view: VIEW,
  query: {
    layout: null,
    filter: null,
    sortBy: null,
    groupBy: [groupBy],
    verticalGroupBy: null,
    perCell: 25,
    visibleFields: null,
    page: { groups: { after } },
    slice: null,
    sliceBy: null,
    fieldSums: null,
  },
  items,
  callerLogin: undefined,
  now: 0,
  role: "read" as const,
  views: [VIEW],
});

/** Every page's groups, following each page's cursor to the last. */
function pagesOf(items: readonly Projects.ItemVal[]): string[][] {
  const pages: string[][] = [];
  let after: string | null = null;
  do {
    const g: Projects.Grid = grid(inputOf(items, after));
    expect([g.groupsBefore, g.groupsMore]).toEqual([
      pages.flat().length,
      new Set(items.map((i) => JSON.stringify(i.values))).size -
        pages.flat().length -
        g.groups.length,
    ]);
    pages.push(g.groups.map((x) => x.name));
    after = g.groupsAfter;
  } while (after !== null);
  return pages;
}

describe("a view's groups", () => {
  it("shares a page among small groups, well past twenty of them", () => {
    expect(pagesOf(itemsIn(26, 4)).map((p) => p.length)).toEqual([26]);
  });

  it("reaches every group once, in order, however many there are", () => {
    const pages = pagesOf(itemsIn(230, 1));
    expect(pages.map((p) => p.length)).toEqual([100, 100, 30]);
    expect(pages.flat()).toEqual([...new Set(pages.flat())].sort());
  });

  it("ends a page before its rows pass the limit, counting each group's first page", () => {
    // 25 rows of each 40 are drawn, so 20 groups fill the page.
    expect(pagesOf(itemsIn(45, 40)).map((p) => p.length)).toEqual([20, 20, 5]);
  });

  it("goes back a page at a time from the last, to the first, every group once", () => {
    const check = (items: readonly Projects.ItemVal[]) => {
      let g: Projects.Grid = grid(inputOf(items, null));
      while (g.groupsAfter !== null) g = grid(inputOf(items, g.groupsAfter));
      const seen = [g.groups.map((x) => x.name)];
      while (g.groupsPrevious !== null) {
        const before = g.groupsBefore;
        const { after, count } = g.groupsPrevious;
        g = grid(inputOf(items, after));
        expect([
          g.groupsBefore + count,
          g.groupsBefore + g.groups.length,
        ]).toEqual([before, before]);
        seen.unshift(g.groups.map((x) => x.name));
      }
      expect(g.groupsBefore).toBe(0);
      const all = seen.flat();
      expect(all).toEqual([...new Set(all)].sort());
      return seen.map((p) => p.length);
    };
    expect(check(itemsIn(230, 1))).toEqual([100, 100, 30]);
    expect(check(itemsIn(45, 40)).reduce((a, b) => a + b, 0)).toBe(45);
  });

  it("gives a roadmap the same pages", () => {
    const items = itemsIn(130, 1);
    const at = (after: string | null) => {
      const i = inputOf(items, after);
      return roadmap({
        ...i,
        query: {
          ...i.query,
          startField: null,
          targetField: null,
          markers: null,
          window: null,
        },
      });
    };
    const first = at(null);
    const rest = at(first.groupsAfter);
    expect([
      first.groups.length,
      first.groupsMore,
      rest.groups.length,
      rest.groupsBefore,
      rest.groupsAfter,
    ]).toEqual([100, 30, 30, 100, null]);
  });

  it("answers a roadmap with the view as it's saved, so its layout shows as a change", () => {
    const i = inputOf(itemsIn(1, 1), null);
    const r = roadmap({
      ...i,
      query: {
        ...i.query,
        layout: "roadmap",
        startField: null,
        targetField: null,
        markers: null,
        window: null,
      },
    });
    expect([r.view.layout, r.applied.layout]).toEqual(["table", "roadmap"]);
  });

  it("draws the first page for one the groups no longer reach", () => {
    const far = grid(inputOf(itemsIn(130, 1), null)).groupsAfter;
    const g = grid(inputOf(itemsIn(3, 1), far));
    expect([g.groupsBefore, g.groups.length]).toEqual([0, 3]);
  });
});

describe('"No <field>"', () => {
  const names = (items: readonly Projects.ItemVal[], groupBy: number) =>
    grid(inputOf(items, null, groupBy)).groups.map((g) => [g.name, g.count]);

  it("is the first group when an item has no value, and no group when none does", () => {
    const [a, b] = itemsIn(2, 1);
    if (a === undefined || b === undefined) throw new Error("two items");
    expect(names([a, unset(b)], EPIC)).toEqual([
      ["No Epic", 1],
      ["Epic 0000", 1],
    ]);
    expect(names([a, b], EPIC)).toEqual([
      ["Epic 0000", 1],
      ["Epic 0001", 1],
    ]);
  });

  it("stays when there's no other group, so an item can be added", () => {
    expect(names([], EPIC)).toEqual([["No Epic", 0]]);
  });

  it("leaves a select's own empty options, which take a new item or a drop", () => {
    const staged = itemsIn(1, 1).map((i) => ({
      ...i,
      values: [{ fieldId: STAGE, kind: "option", optionId: "o1" } as const],
    }));
    expect(names(staged, STAGE)).toEqual([
      ["Draft", 1],
      ["Shipped", 0],
    ]);
  });
});

describe("a row's Blocked", () => {
  const issue = (
    state: "open" | "closed",
    blocked?: boolean,
  ): Projects.ItemVal => ({
    itemId: 1,
    content: {
      type: "Issue",
      facts: {
        repoId: 7,
        owner: "acme",
        repo: "harbor",
        number: 3,
        isPull: false,
        title: "Berths",
        state,
        stateReason: null,
        merged: false,
        type: null,
        author: null,
        assignees: [],
        labels: [],
        milestone: null,
        parent: null,
        subIssues: { total: 0, completed: 0 },
        createdAt: 0,
        updatedAt: 0,
        closedAt: null,
        ...(blocked === undefined ? {} : { blocked }),
      },
    },
    creator: PERSON,
    position: 1,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    values: [],
  });
  const blockedOf = (i: Projects.ItemVal) =>
    grid(inputOf([i], null)).groups[0]?.cells[0]?.rows[0]?.blocked;

  it("is an open issue's that waits on another, never a closed one's", () => {
    expect([
      blockedOf(issue("open", true)),
      blockedOf(issue("open")),
      blockedOf(issue("closed", true)),
    ]).toEqual([true, false, false]);
  });
});
