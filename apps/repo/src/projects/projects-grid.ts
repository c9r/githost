// A board's or a table's one read (GET /views/:n/grid), and GitHub's view items (GET /views/:n/items):
// the view's filter, sort and groupings, with the caller's unsaved overrides, over the Project's items
// in its own object. Groups (`group_by`) by columns (`vertical_group_by`, a board's), each cell paged;
// "No <field>" first. Pure: the caller hands it the items it read (projects-sql selectLiveItems), so a
// read is one call to the Project whatever the number of items, groups or cells.
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsFilter from "./projects-filter.ts";
import * as Projects from "./projects.ts";

const NONE = "none";
const ALL = "all";

/** What a grid is drawn from. */
interface GridInput {
  readonly project: Projects.ProjectVal;
  readonly fields: readonly Projects.FieldVal[];
  readonly view: Projects.ViewVal;
  readonly query: Projects.GridQuery;
  /** Every item not archived. */
  readonly items: readonly Projects.ItemVal[];
  readonly callerLogin: string | undefined;
  readonly now: number;
}

const lc = (s: string): string => s.toLowerCase();

const factsOf = (i: Projects.ItemVal): Projects.ContentFacts | undefined =>
  i.content.type === "DraftIssue" ? undefined : i.content.facts;

const titleOf = (i: Projects.ItemVal): string =>
  i.content.type === "DraftIssue"
    ? i.content.draft.title
    : i.content.facts.title;

const assigneesOf = (i: Projects.ItemVal): readonly Projects.ProjectPerson[] =>
  i.content.type === "DraftIssue"
    ? i.content.draft.assignees
    : i.content.facts.assignees;

const valueOf = (i: Projects.ItemVal, fieldId: number) =>
  i.values.find((v) => v.fieldId === fieldId);

// ---- headings: a field's groups, in order ----

const DAY = 86_400_000;

function heading(key: string, name: string): Projects.Heading {
  return {
    key,
    name,
    color: null,
    description: null,
    person: null,
    iteration: null,
  };
}

/** A grouping field's "No <field>" heading. */
const noneOf = (f: Projects.FieldVal): Projects.Heading =>
  heading(NONE, "No " + f.name);

/**
 * The keys an item falls under for field `f`: one for most fields, one per assignee or label (it
 * shows in each), [] for none (it goes under "No <field>").
 */
function keysOf(i: Projects.ItemVal, f: Projects.FieldVal): string[] {
  const facts = factsOf(i);
  switch (f.dataType) {
    case "SINGLE_SELECT": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "option" ? [v.optionId] : [];
    }
    case "ITERATION": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "iteration" ? [v.iterationId] : [];
    }
    case "TEXT": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "text" ? ["t:" + v.text] : [];
    }
    case "NUMBER": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "number" ? ["n:" + String(v.number)] : [];
    }
    case "DATE": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "date" ? ["d:" + v.date] : [];
    }
    case "ASSIGNEES":
      return assigneesOf(i).map((p) => "u:" + String(p.id));
    case "LABELS":
      return (facts?.labels ?? []).map((l) => "l:" + l.name);
    case "REPOSITORY":
      return facts === undefined ? [] : ["r:" + String(facts.repoId)];
    case "MILESTONE":
      return facts?.milestone === null || facts?.milestone === undefined
        ? []
        : ["m:" + facts.milestone.title];
    case "ISSUE_TYPE":
      return facts?.type === null || facts?.type === undefined
        ? []
        : ["y:" + facts.type];
    case "PARENT_ISSUE":
      return facts?.parent === null || facts?.parent === undefined
        ? []
        : ["p:" + String(facts.repoId) + "#" + String(facts.parent)];
    default:
      return [];
  }
}

/**
 * Every heading field `f` gives the items, "No <field>" first; then a single select's options and an
 * iteration's iterations in their order (each, whether or not an item has it), or the values items
 * hold: people and labels by name, repositories by full name, milestones by due date (undated last),
 * types and text by value, numbers and dates ascending.
 */
function headingsOf(
  f: Projects.FieldVal,
  items: readonly Projects.ItemVal[],
  now: number,
): Projects.Heading[] {
  if (f.dataType === "SINGLE_SELECT")
    return [
      noneOf(f),
      ...f.options.map((o) => ({
        ...heading(o.id, o.name),
        color: o.color,
        description: o.description === "" ? null : o.description,
      })),
    ];
  if (f.dataType === "ITERATION") {
    const its = [...(f.iteration?.iterations ?? [])].sort((a, b) =>
      a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0,
    );
    return [
      noneOf(f),
      ...its.map((it) => {
        const start = Date.parse(it.startDate + "T00:00:00Z");
        return {
          ...heading(it.id, it.title),
          iteration: {
            startDate: it.startDate,
            duration: it.duration,
            current: start <= now && now < start + it.duration * DAY,
          },
        };
      }),
    ];
  }
  // The values items hold, each once, with what its heading draws and the key it sorts by.
  const seen = new Map<
    string,
    { readonly h: Projects.Heading; readonly sort: string | number }
  >();
  for (const i of items) {
    const facts = factsOf(i);
    for (const key of keysOf(i, f)) {
      if (seen.has(key)) continue;
      const value = key.slice(2);
      switch (f.dataType) {
        case "ASSIGNEES": {
          const p = assigneesOf(i).find((x) => "u:" + String(x.id) === key);
          if (p !== undefined)
            seen.set(key, {
              h: { ...heading(key, p.login), person: p },
              sort: lc(p.login),
            });
          break;
        }
        case "LABELS": {
          const l = facts?.labels.find((x) => "l:" + x.name === key);
          seen.set(key, { h: heading(key, value), sort: lc(l?.name ?? value) });
          break;
        }
        case "REPOSITORY": {
          const name = (facts?.owner ?? "") + "/" + (facts?.repo ?? "");
          seen.set(key, { h: heading(key, name), sort: lc(name) });
          break;
        }
        case "MILESTONE":
          seen.set(key, {
            h: heading(key, value),
            // Undated last; then by title.
            sort: facts?.milestone?.dueOn ?? Number.MAX_SAFE_INTEGER,
          });
          break;
        case "NUMBER":
          seen.set(key, { h: heading(key, value), sort: Number(value) });
          break;
        case "PARENT_ISSUE":
          seen.set(key, {
            h: heading(
              key,
              facts?.parentTitle ?? "#" + String(facts?.parent ?? ""),
            ),
            sort: lc(facts?.parentTitle ?? value),
          });
          break;
        default:
          seen.set(key, { h: heading(key, value), sort: lc(value) });
      }
    }
  }
  const rest = [...seen.values()].sort((a, b) =>
    a.sort < b.sort
      ? -1
      : a.sort > b.sort
        ? 1
        : a.h.name < b.h.name
          ? -1
          : a.h.name > b.h.name
            ? 1
            : 0,
  );
  return [noneOf(f), ...rest.map((x) => x.h)];
}

// ---- sorting ----

/** What an item sorts by for field `f`: undefined (none) sorts last, whichever the direction. */
function sortKey(
  i: Projects.ItemVal,
  f: Projects.FieldVal,
): string | number | undefined {
  const facts = factsOf(i);
  switch (f.dataType) {
    case "TITLE":
      return lc(titleOf(i));
    case "SINGLE_SELECT": {
      const v = valueOf(i, f.fieldId);
      const at =
        v?.kind === "option"
          ? f.options.findIndex((o) => o.id === v.optionId)
          : -1;
      return at < 0 ? undefined : at;
    }
    case "ITERATION": {
      const v = valueOf(i, f.fieldId);
      const it =
        v?.kind === "iteration"
          ? f.iteration?.iterations.find((x) => x.id === v.iterationId)
          : undefined;
      return it?.startDate;
    }
    case "TEXT": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "text" ? lc(v.text) : undefined;
    }
    case "NUMBER": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "number" ? v.number : undefined;
    }
    case "DATE": {
      const v = valueOf(i, f.fieldId);
      return v?.kind === "date" ? v.date : undefined;
    }
    case "ASSIGNEES": {
      const first = assigneesOf(i)[0];
      return first === undefined ? undefined : lc(first.login);
    }
    case "LABELS": {
      const first = facts?.labels[0];
      return first === undefined ? undefined : lc(first.name);
    }
    case "MILESTONE":
      return facts?.milestone === null || facts?.milestone === undefined
        ? undefined
        : lc(facts.milestone.title);
    case "REPOSITORY":
      return facts === undefined
        ? undefined
        : lc(facts.owner + "/" + facts.repo);
    case "ISSUE_TYPE":
      return facts?.type === null || facts?.type === undefined
        ? undefined
        : lc(facts.type);
    case "PARENT_ISSUE":
      return facts?.parent ?? undefined;
    case "SUB_ISSUES_PROGRESS":
      return facts === undefined || facts.subIssues.total === 0
        ? undefined
        : facts.subIssues.completed / facts.subIssues.total;
    default:
      return undefined;
  }
}

/** The items in the view's order: its sorts in turn, then their position (GitHub's manual order). */
function sorted(
  items: readonly Projects.ItemVal[],
  sorts: readonly Projects.ViewSort[],
  fields: readonly Projects.FieldVal[],
): Projects.ItemVal[] {
  const by = sorts.flatMap((s) => {
    const f = fields.find((x) => x.fieldId === s.fieldId);
    return f === undefined ? [] : [{ f, desc: s.direction === "desc" }];
  });
  const keyed = items.map((i) => ({
    i,
    keys: by.map((b) => sortKey(i, b.f)),
  }));
  keyed.sort((a, b) => {
    for (let k = 0; k < by.length; k += 1) {
      const x = a.keys[k];
      const y = b.keys[k];
      if (x === y) continue;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      const c = x < y ? -1 : 1;
      return by[k]?.desc === true ? -c : c;
    }
    return a.i.position !== b.i.position
      ? a.i.position - b.i.position
      : a.i.itemId - b.i.itemId;
  });
  return keyed.map((x) => x.i);
}

// ---- rows ----

function rowOf(
  i: Projects.ItemVal,
  visible: ReadonlySet<number>,
): Projects.GridRow {
  const values = i.values.filter((v) => visible.has(v.fieldId));
  if (i.content.type === "DraftIssue")
    return {
      itemId: i.itemId,
      position: i.position,
      type: "DraftIssue",
      title: i.content.draft.title,
      number: null,
      repo: null,
      state: null,
      stateReason: null,
      merged: false,
      draft: false,
      issueType: null,
      assignees: i.content.draft.assignees,
      labels: [],
      parent: null,
      subIssues: { total: 0, completed: 0 },
      updatedAt: i.updatedAt,
      itemUpdatedAt: i.updatedAt,
      values,
    };
  const f = i.content.facts;
  return {
    itemId: i.itemId,
    position: i.position,
    type: i.content.type,
    title: f.title,
    number: f.number,
    repo: { owner: f.owner, name: f.repo },
    state: f.state,
    stateReason: f.stateReason,
    merged: f.merged,
    draft: f.draft ?? false,
    issueType: f.type,
    assignees: f.assignees,
    labels: f.labels.map((l) => ({ name: l.name, color: l.color })),
    parent:
      f.parent === null
        ? null
        : { number: f.parent, title: f.parentTitle ?? null },
    subIssues: f.subIssues,
    updatedAt: f.updatedAt,
    itemUpdatedAt: i.updatedAt,
    values,
  };
}

// ---- cursors: an offset into an ordered list, opaque to the caller ----

const cursorOf = (prefix: string, n: number): string =>
  btoa(prefix + String(n)).replace(/=+$/, "");

const badCursor = (): never => {
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "after isn't a cursor this read gave",
  });
};

function offsetOf(prefix: string, cursor: string | null): number {
  if (cursor === null) return 0;
  let s: string;
  try {
    s = atob(cursor);
  } catch {
    return badCursor();
  }
  const m = new RegExp("^" + prefix + "(\\d{1,6})$").exec(s);
  return m === null ? badCursor() : Number(m[1]);
}

// ---- the grid ----

/** The view as this read applies it: the saved view, overridden by the query. */
function appliedOf(
  view: Projects.ViewVal,
  q: Projects.GridQuery,
): Projects.Grid["applied"] {
  return {
    filter: q.filter ?? view.filter,
    sortBy: q.sortBy ?? view.sortBy,
    groupBy: q.groupBy ?? view.groupBy,
    verticalGroupBy: q.verticalGroupBy ?? view.verticalGroupBy,
  };
}

/** The items the filter keeps, in the view's order, and what of the filter didn't apply. */
function matching(
  input: Omit<GridInput, "query">,
  applied: Projects.Grid["applied"],
): {
  readonly items: Projects.ItemVal[];
  readonly errors: readonly Projects.FilterError[];
} {
  const { match, errors } = ProjectsFilter.compile(applied.filter, {
    fields: input.fields,
    callerLogin: input.callerLogin,
    now: input.now,
  });
  return {
    items: sorted(input.items.filter(match), applied.sortBy, input.fields),
    errors,
  };
}

function grid(input: GridInput): Projects.Grid {
  const { view, fields, query } = input;
  const applied = appliedOf(view, query);
  const { items, errors } = matching(input, applied);
  const visible = new Set(view.visibleFields);
  const fieldOf = (ids: readonly number[]) => {
    const id = ids[0];
    return id === undefined ? undefined : fields.find((f) => f.fieldId === id);
  };
  // Columns are a board's: a table or a roadmap is one column.
  const colField =
    view.layout === "board" ? fieldOf(applied.verticalGroupBy) : undefined;
  const rowField = fieldOf(applied.groupBy);
  const colKeys = (i: Projects.ItemVal): string[] => {
    if (colField === undefined) return [ALL];
    const ks = keysOf(i, colField);
    return ks.length === 0 ? [NONE] : ks;
  };
  const rowKeys = (i: Projects.ItemVal): string[] => {
    if (rowField === undefined) return [ALL];
    const ks = keysOf(i, rowField);
    return ks.length === 0 ? [NONE] : ks;
  };
  // Every cell's items, in order: group key → column key → items.
  const cells = new Map<string, Map<string, Projects.ItemVal[]>>();
  const columnCount = new Map<string, number>();
  for (const i of items) {
    const cs = colKeys(i);
    for (const c of cs) columnCount.set(c, (columnCount.get(c) ?? 0) + 1);
    for (const g of rowKeys(i)) {
      const row = cells.get(g) ?? new Map<string, Projects.ItemVal[]>();
      cells.set(g, row);
      for (const c of cs) {
        const list = row.get(c) ?? [];
        list.push(i);
        row.set(c, list);
      }
    }
  }
  const hidden = new Set(view.columns.hidden);
  const columns: Projects.GridColumn[] = (
    colField === undefined
      ? [heading(ALL, view.name)]
      : headingsOf(colField, items, input.now)
  ).map((h) => ({
    ...h,
    limit: view.columns.limits[h.key] ?? null,
    hidden: colField !== undefined && hidden.has(h.key),
    count: columnCount.get(h.key) ?? 0,
  }));
  const shown = columns.filter((c) => !c.hidden);
  const groupHeads =
    rowField === undefined
      ? [heading(ALL, view.name)]
      : headingsOf(rowField, items, input.now);
  const perCell = Math.max(1, Math.min(Projects.MAX_PER_CELL, query.perCell));
  const cellOf = (g: string, c: string, from: number): Projects.GridCell => {
    const all = cells.get(g)?.get(c) ?? [];
    const page = all.slice(from, from + perCell);
    const next = from + page.length;
    return {
      column: c,
      count: all.length,
      rows: page.map((i) => rowOf(i, visible)),
      after: next < all.length ? cursorOf("C", next) : null,
      sums: null,
    };
  };
  const countOf = (g: string): number => {
    const ids = new Set<number>();
    for (const list of cells.get(g)?.values() ?? [])
      for (const i of list) ids.add(i.itemId);
    return ids.size;
  };
  const groupOf = (
    h: Projects.Heading,
    cs: Projects.GridCell[],
  ): Projects.GridGroup => ({
    ...h,
    count: countOf(h.key),
    cells: cs,
    sums: null,
  });
  const base = {
    project: input.project,
    view,
    applied,
    filterErrors: errors,
    manualOrder: applied.sortBy.length === 0,
    fields,
    columns,
    total: items.length,
  };
  const page = query.page;
  if ("cell" in page) {
    // "Load more": one cell's next page, in the group it belongs to.
    const h = groupHeads.find((x) => x.key === page.cell.group);
    if (h === undefined || !shown.some((c) => c.key === page.cell.column))
      return { ...base, groups: [], groupsAfter: null, groupsMore: 0 };
    return {
      ...base,
      groups: [
        groupOf(h, [
          cellOf(h.key, page.cell.column, offsetOf("C", page.cell.after)),
        ]),
      ],
      groupsAfter: null,
      groupsMore: 0,
    };
  }
  const from = offsetOf("G", page.groups.after);
  const heads = groupHeads.slice(from, from + Projects.MAX_GROUPS);
  const next = from + heads.length;
  return {
    ...base,
    groups: heads.map((h) =>
      groupOf(
        h,
        shown.map((c) => cellOf(h.key, c.key, 0)),
      ),
    ),
    groupsAfter: next < groupHeads.length ? cursorOf("G", next) : null,
    groupsMore: groupHeads.length - next,
  };
}

/** GitHub's view items: the view's filter, in its order, a page (`after` an offset cursor). */
function viewItems(
  input: Omit<GridInput, "query">,
  q: Projects.ViewItemsQuery,
): {
  readonly items: readonly Projects.ItemVal[];
  readonly total: number;
  readonly after: string | null;
} {
  const { items } = matching(
    input,
    appliedOf(input.view, {
      filter: null,
      sortBy: null,
      groupBy: null,
      verticalGroupBy: null,
      perCell: 1,
      page: { groups: { after: null } },
    }),
  );
  const from = offsetOf("V", q.after);
  const page = items.slice(from, from + q.first);
  const next = from + page.length;
  return {
    items: page,
    total: items.length,
    after: next < items.length ? cursorOf("V", next) : null,
  };
}

export type { GridInput };
export { grid, headingsOf, keysOf, sorted, viewItems };
