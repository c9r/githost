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
  /** The caller's role, and every view (for its tabs). */
  readonly role: Projects.ProjectRole;
  readonly views: readonly Projects.ViewVal[];
}

const lc = (s: string): string => s.toLowerCase();

const factsOf = (i: Projects.ItemVal): Projects.ContentFacts | undefined =>
  Projects.contentFacts(i.content);

const titleOf = (i: Projects.ItemVal): string =>
  i.content.type === "DraftIssue"
    ? i.content.draft.title
    : (factsOf(i)?.title ?? "");

const assigneesOf = (i: Projects.ItemVal): readonly Projects.ProjectPerson[] =>
  i.content.type === "DraftIssue"
    ? i.content.draft.assignees
    : (factsOf(i)?.assignees ?? []);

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

/** A redacted item's title, as GitHub's own board words it. */
const REDACTED_TITLE = "You don't have permission to access this item";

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
      blocked: false,
      issueType: null,
      assignees: i.content.draft.assignees,
      labels: [],
      parent: null,
      subIssues: { total: 0, completed: 0 },
      linkedPulls: [],
      reviewers: [],
      updatedAt: i.updatedAt,
      itemUpdatedAt: i.updatedAt,
      values,
    };
  if (i.content.type === "Redacted")
    return {
      itemId: i.itemId,
      position: i.position,
      type: "Redacted",
      title: REDACTED_TITLE,
      number: null,
      repo: null,
      state: null,
      stateReason: null,
      merged: false,
      draft: false,
      blocked: false,
      issueType: null,
      assignees: [],
      labels: [],
      parent: null,
      subIssues: { total: 0, completed: 0 },
      linkedPulls: [],
      reviewers: [],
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
    blocked: f.state === "open" && f.blocked === true,
    issueType: f.type,
    assignees: f.assignees,
    labels: f.labels.map((l) => ({ name: l.name, color: l.color })),
    parent:
      f.parent === null
        ? null
        : { number: f.parent, title: f.parentTitle ?? null },
    subIssues: f.subIssues,
    linkedPulls: f.linkedPulls ?? [],
    reviewers: f.reviewers ?? [],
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
  fields: readonly Projects.FieldVal[],
): Projects.Grid["applied"] {
  const layout = q.layout ?? view.layout;
  // A board's columns: the query's, else the view's, else Status (a table saved without any).
  const status = fields.find((f) => f.name === "Status")?.fieldId;
  const columns =
    q.verticalGroupBy ??
    (layout === "board" &&
    view.verticalGroupBy.length === 0 &&
    status !== undefined
      ? [status]
      : view.verticalGroupBy);
  return {
    layout,
    filter: q.filter ?? view.filter,
    sortBy: q.sortBy ?? view.sortBy,
    groupBy: q.groupBy ?? view.groupBy,
    verticalGroupBy: columns,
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

/** Fields with no one value to slice by: projects-ops.ts refuses to save them, so an address's is left out. */
const UNSLICEABLE: ReadonlySet<Projects.FieldType> = new Set([
  "TITLE",
  "REVIEWERS",
  "LINKED_PULL_REQUESTS",
  "SUB_ISSUES_PROGRESS",
]);

/** A grid, and every group's items by column (group key → column key → items, in order). */
function build(input: GridInput): {
  readonly grid: Projects.Grid;
  readonly cells: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly Projects.ItemVal[]>
  >;
} {
  const { view, fields, query } = input;
  const applied = appliedOf(view, query, fields);
  const { items: matched, errors } = matching(input, applied);
  // GitHub's slice panel: the slice field's values under the filter, each counted; then the slice.
  const sliceBy = query.sliceBy === null ? view.sliceBy : query.sliceBy.field;
  const sliceField =
    sliceBy === null
      ? undefined
      : fields.find(
          (f) => f.fieldId === sliceBy && !UNSLICEABLE.has(f.dataType),
        );
  let items = matched;
  let slice: Projects.Slice | null = null;
  if (sliceField !== undefined) {
    const sliceKeys = (i: Projects.ItemVal): string[] => {
      const ks = keysOf(i, sliceField);
      return ks.length === 0 ? [NONE] : ks;
    };
    const counts = new Map<string, number>();
    for (const i of matched)
      for (const k of sliceKeys(i)) counts.set(k, (counts.get(k) ?? 0) + 1);
    const want = query.slice;
    if (want !== null)
      items = matched.filter((i) => sliceKeys(i).includes(want));
    slice = {
      field: sliceField.fieldId,
      applied: want,
      values: headingsOf(sliceField, matched, input.now).map((h) => ({
        ...h,
        count: counts.get(h.key) ?? 0,
      })),
    };
  }
  // The view's field sums over some items; null when it sums nothing.
  const asked = query.fieldSums ?? view.fieldSums;
  const sumIds = asked.fields.filter((id) =>
    fields.some((f) => f.fieldId === id && f.dataType === "NUMBER"),
  );
  const summing = asked.count || sumIds.length > 0;
  const sumsOf = (list: Iterable<Projects.ItemVal>): Projects.Sums | null => {
    if (!summing) return null;
    let n = 0;
    const totals: Record<string, number> = {};
    for (const id of sumIds) totals[String(id)] = 0;
    for (const i of list) {
      n += 1;
      for (const id of sumIds) {
        const v = valueOf(i, id);
        if (v?.kind === "number")
          totals[String(id)] = (totals[String(id)] ?? 0) + v.number;
      }
    }
    return { count: asked.count ? n : null, fields: totals };
  };
  const visible = new Set(query.visibleFields ?? view.visibleFields);
  const fieldOf = (ids: readonly number[]) => {
    const id = ids[0];
    return id === undefined ? undefined : fields.find((f) => f.fieldId === id);
  };
  // Columns are a board's: a table or a roadmap is one column.
  const colField =
    applied.layout === "board" ? fieldOf(applied.verticalGroupBy) : undefined;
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
  const columnItems = new Map<string, Projects.ItemVal[]>();
  for (const i of items) {
    const cs = colKeys(i);
    for (const c of cs) {
      const list = columnItems.get(c) ?? [];
      list.push(i);
      columnItems.set(c, list);
    }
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
    count: columnItems.get(h.key)?.length ?? 0,
    sums: sumsOf(columnItems.get(h.key) ?? []),
  }));
  const shown = columns.filter((c) => !c.hidden);
  // "No <field>" is a group only when an item is in it, or when there'd be no group at all (a new
  // item needs one to be added in). An option or an iteration is a group whether or not it's empty.
  const allHeads =
    rowField === undefined
      ? [heading(ALL, view.name)]
      : headingsOf(rowField, items, input.now);
  const groupHeads =
    allHeads.length === 1 || cells.has(NONE)
      ? allHeads
      : allHeads.filter((h) => h.key !== NONE);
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
      sums: sumsOf(all),
    };
  };
  /** A group's items, each once (an item shows in each of its columns). */
  const itemsOf = (g: string): Projects.ItemVal[] => {
    const byId = new Map<number, Projects.ItemVal>();
    for (const list of cells.get(g)?.values() ?? [])
      for (const i of list) byId.set(i.itemId, i);
    return [...byId.values()];
  };
  const groupOf = (
    h: Projects.Heading,
    cs: Projects.GridCell[],
  ): Projects.GridGroup => ({
    ...h,
    ...((): { count: number; sums: Projects.Sums | null } => {
      const all = itemsOf(h.key);
      return { count: all.length, sums: sumsOf(all) };
    })(),
    cells: cs,
  });
  const base = {
    project: input.project,
    role: input.role,
    views: input.views.map((v): Projects.ViewTab => ({
      number: v.number,
      name: v.name,
      layout: v.layout,
    })),
    view,
    applied,
    filterErrors: errors,
    manualOrder: applied.sortBy.length === 0,
    fields,
    columns,
    total: items.length,
    slice,
  };
  const page = query.page;
  if ("cell" in page) {
    // "Load more": one cell's next page, in the group it belongs to.
    const h = groupHeads.find((x) => x.key === page.cell.group);
    if (h === undefined || !shown.some((c) => c.key === page.cell.column))
      return {
        grid: {
          ...base,
          groups: [],
          groupsAfter: null,
          groupsBefore: 0,
          groupsMore: 0,
          groupsPrevious: null,
        },
        cells,
      };
    return {
      grid: {
        ...base,
        groups: [
          groupOf(h, [
            cellOf(h.key, page.cell.column, offsetOf("C", page.cell.after)),
          ]),
        ],
        groupsAfter: null,
        groupsBefore: 0,
        groupsMore: 0,
        groupsPrevious: null,
      },
      cells,
    };
  }
  // A page the groups no longer reach (a filter, or a group gone since) is the first one.
  const start = offsetOf("G", page.groups.after);
  const from = start < groupHeads.length ? start : 0;
  const firstRows = (g: string): number =>
    shown.reduce(
      (n, c) => n + Math.min(perCell, cells.get(g)?.get(c.key)?.length ?? 0),
      0,
    );
  const heads: Projects.Heading[] = [];
  let rows = 0;
  for (const h of groupHeads.slice(from, from + Projects.MAX_GROUPS)) {
    rows += firstRows(h.key);
    if (heads.length > 0 && rows > Projects.MAX_GROUP_ROWS) break;
    heads.push(h);
  }
  const next = from + heads.length;
  // The page before: as many groups back as a page going forward would hold, by the same rule.
  let back = from;
  let backRows = 0;
  while (back > 0 && from - back < Projects.MAX_GROUPS) {
    backRows += firstRows(groupHeads[back - 1]?.key ?? "");
    if (back < from && backRows > Projects.MAX_GROUP_ROWS) break;
    back--;
  }
  return {
    grid: {
      ...base,
      groups: heads.map((h) =>
        groupOf(
          h,
          shown.map((c) => cellOf(h.key, c.key, 0)),
        ),
      ),
      groupsAfter: next < groupHeads.length ? cursorOf("G", next) : null,
      groupsBefore: from,
      groupsMore: groupHeads.length - next,
      groupsPrevious:
        from === 0
          ? null
          : {
              after: back === 0 ? null : cursorOf("G", back),
              count: from - back,
            },
    },
    cells,
  };
}

const grid = (input: GridInput): Projects.Grid => build(input).grid;

// ---- the roadmap ----

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** An iteration's last day, YYYY-MM-DD. */
const lastDayOf = (it: Projects.FieldIteration): string =>
  dayOf(Date.parse(it.startDate + "T00:00:00Z") + (it.duration - 1) * DAY);

function endOf(
  i: Projects.ItemVal,
  f: Projects.FieldVal | undefined,
): Projects.RoadmapEnd {
  if (f === undefined) return null;
  const v = valueOf(i, f.fieldId);
  if (v?.kind === "date") return { date: v.date };
  if (v?.kind !== "iteration") return null;
  const it = f.iteration?.iterations.find((x) => x.id === v.iterationId);
  return it === undefined ? null : { iteration: it };
}

/** A bar end's first or last day. */
const dayAt = (e: Projects.RoadmapEnd, last: boolean): string | undefined =>
  e === null
    ? undefined
    : "date" in e
      ? e.date
      : last
        ? lastDayOf(e.iteration)
        : e.iteration.startDate;

/**
 * The date fields a roadmap uses for an end its view doesn't name, as GitHub "will attempt to use
 * existing date and iteration fields": a date field named for a start (Start, Begin) and one named for a target
 * (Target, Due, End, Finish, Deadline); a lone date field left over is the target; with no date field
 * at all, a lone iteration field is both. In field order, so the guess is stable.
 */
function datesGuessed(fields: readonly Projects.FieldVal[]): {
  readonly startField: number | null;
  readonly targetField: number | null;
} {
  const ordered = [...fields].sort((a, b) => a.position - b.position);
  const dates = ordered.filter((f) => f.dataType === "DATE");
  const start = dates.find((f) => /\b(start|begin)/i.test(f.name));
  const named = dates.find(
    (f) => f !== start && /\b(target|due|end|finish|deadline)/i.test(f.name),
  );
  const rest = dates.filter((f) => f !== start && f !== named);
  const target = named ?? (rest.length === 1 ? rest[0] : undefined);
  if (start !== undefined || target !== undefined)
    return {
      startField: start?.fieldId ?? null,
      targetField: target?.fieldId ?? null,
    };
  const iterations = ordered.filter((f) => f.dataType === "ITERATION");
  const only = iterations.length === 1 ? iterations[0] : undefined;
  return only === undefined
    ? { startField: null, targetField: null }
    : { startField: only.fieldId, targetField: only.fieldId };
}

/**
 * A roadmap's one read: the grid's groups, one column, so a group's cell is the whole group (its
 * span is over every item, its rows a page), each row with its bar's ends, its marker dates and its
 * milestone; and the iterations and milestones its markers draw. Pure, like the grid.
 */
function roadmap(
  input: Omit<GridInput, "query"> & { readonly query: Projects.RoadmapQuery },
): Projects.Roadmap {
  const { view, fields, query } = input;
  // The address's, else the view's, else the one it would guess. Each end is guessed by itself, so
  // naming a start never takes away the target the roadmap was already drawing.
  const guess = datesGuessed(fields);
  const startId =
    query.startField ?? view.roadmap.startField ?? guess.startField;
  const targetId =
    query.targetField ?? view.roadmap.targetField ?? guess.targetField;
  const markers = query.markers ?? view.roadmap.markers;
  const win = query.window;
  const { grid: g, cells } = build({
    ...input,
    // The query says the layout; the view stays as saved, so the page knows it's an unsaved change.
    query: { ...query, layout: "roadmap" },
  });
  const fieldOf = (id: number | null) =>
    id === null ? undefined : fields.find((f) => f.fieldId === id);
  const startField = fieldOf(startId);
  const targetField = fieldOf(targetId);
  const dateFields = markers.flatMap((m) =>
    m.kind === "date" ? [m.fieldId] : [],
  );
  const byId = new Map(input.items.map((i) => [i.itemId, i]));
  const rowOfGrid = (r: Projects.GridRow): Projects.RoadmapRow => {
    const i = byId.get(r.itemId);
    const facts = i === undefined ? undefined : factsOf(i);
    const ms = facts?.milestone ?? null;
    const dates: Record<string, string | null> = {};
    for (const id of dateFields) {
      const v = i === undefined ? undefined : valueOf(i, id);
      dates[String(id)] = v?.kind === "date" ? v.date : null;
    }
    return {
      ...r,
      start: i === undefined ? null : endOf(i, startField),
      target: i === undefined ? null : endOf(i, targetField),
      dates,
      milestone:
        ms === null
          ? null
          : {
              title: ms.title,
              dueOn: ms.dueOn === null ? null : dayOf(ms.dueOn),
            },
    };
  };
  const spanOf = (key: string): Projects.RoadmapGroup["span"] => {
    let start: string | undefined;
    let target: string | undefined;
    for (const i of cells.get(key)?.get(ALL) ?? []) {
      const s = dayAt(endOf(i, startField), false);
      const t = dayAt(endOf(i, targetField), true);
      if (s !== undefined && (start === undefined || s < start)) start = s;
      if (t !== undefined && (target === undefined || t > target)) target = t;
    }
    return start === undefined && target === undefined
      ? null
      : { start: start ?? null, target: target ?? null };
  };
  const groups = g.groups.map((gr): Projects.RoadmapGroup => {
    const { cells: cs, ...heading } = gr;
    const cell = cs[0];
    return {
      ...heading,
      span: spanOf(gr.key),
      rows: (cell?.rows ?? []).map(rowOfGrid),
      after: cell?.after ?? null,
    };
  });
  // The iteration fields its bars or markers name, each with its iterations.
  const iterIds = new Set<number>();
  for (const f of [startField, targetField])
    if (f?.dataType === "ITERATION") iterIds.add(f.fieldId);
  for (const m of markers) if (m.kind === "iteration") iterIds.add(m.fieldId);
  const iterations = fields.flatMap((f) =>
    iterIds.has(f.fieldId) && f.iteration !== null
      ? [
          {
            fieldId: f.fieldId,
            name: f.name,
            iterations: f.iteration.iterations,
          },
        ]
      : [],
  );
  // The milestones of the items the filter keeps, with a due date, once each (repository and title).
  const milestones = new Map<string, Projects.Roadmap["milestones"][number]>();
  if (markers.some((m) => m.kind === "milestone"))
    for (const byCol of cells.values())
      for (const i of byCol.get(ALL) ?? []) {
        const f = factsOf(i);
        const ms = f?.milestone ?? null;
        if (f === undefined || ms === null || ms.dueOn === null) continue;
        const due = dayOf(ms.dueOn);
        if (win !== null && (due < win.from || due > win.to)) continue;
        const repo = f.owner + "/" + f.repo;
        milestones.set(repo + "\n" + ms.title, {
          title: ms.title,
          dueOn: due,
          repo,
        });
      }
  const { columns: _columns, groups: _groups, applied, ...rest } = g;
  return {
    ...rest,
    applied: {
      ...applied,
      startField: startId,
      targetField: targetId,
      markers,
    },
    groups,
    iterations,
    milestones: [...milestones.values()].sort((a, b) =>
      a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : 0,
    ),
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
    appliedOf(
      input.view,
      {
        layout: null,
        filter: null,
        sortBy: null,
        groupBy: null,
        verticalGroupBy: null,
        perCell: 1,
        page: { groups: { after: null } },
        slice: null,
        sliceBy: null,
        fieldSums: null,
        visibleFields: null,
      },
      input.fields,
    ),
  );
  const from = offsetOf("V", q.after);
  const asked = items.slice(from, from + q.first);
  const page = q.texts ? Projects.withinTextRepos(asked) : asked;
  const next = from + page.length;
  return {
    items: page,
    total: items.length,
    after: next < items.length ? cursorOf("V", next) : null,
  };
}

// ---- insights ----

/** What an insights chart is drawn from: the chart as resolved (its fields exist), every item not archived. */
interface ChartInput {
  readonly fields: readonly Projects.FieldVal[];
  readonly chart: Projects.ChartVal;
  readonly items: readonly Projects.ItemVal[];
  readonly callerLogin: string | undefined;
  readonly now: number;
}

/**
 * GitHub's Insights chart (current charts): the filter's items, counted (or a number field summed)
 * under each X value and, grouped, each group. An item with several assignees or labels counts under
 * each, as GitHub's does. "No <field>" is left out where nothing falls under it.
 */
function chart(
  input: ChartInput,
): Pick<
  Projects.Insights,
  "x" | "groups" | "values" | "more" | "total" | "filterErrors"
> {
  const { fields, chart: c, now } = input;
  const { match, errors } = ProjectsFilter.compile(c.filter ?? "", {
    fields,
    callerLogin: input.callerLogin,
    now,
  });
  const items = input.items.filter(match);
  const fieldOf = (id: number | null): Projects.FieldVal | undefined =>
    id === null ? undefined : fields.find((f) => f.fieldId === id);
  const xField = fieldOf(c.xField);
  const groupField = fieldOf(c.groupField);
  const sumField = fieldOf(c.sumField);
  const amountOf = (i: Projects.ItemVal): number => {
    if (sumField === undefined) return 1;
    const v = valueOf(i, sumField.fieldId);
    return v?.kind === "number" ? v.number : 0;
  };
  const keys = (
    i: Projects.ItemVal,
    f: Projects.FieldVal | undefined,
  ): string[] => {
    if (f === undefined) return [ALL];
    const ks = keysOf(i, f);
    return ks.length === 0 ? [NONE] : ks;
  };
  const cells = new Map<string, number>();
  const xTotals = new Map<string, number>();
  const groupTotals = new Map<string, number>();
  let total = 0;
  for (const i of items) {
    const n = amountOf(i);
    total += n;
    const xs = keys(i, xField);
    const gs = keys(i, groupField);
    for (const x of xs) xTotals.set(x, (xTotals.get(x) ?? 0) + n);
    for (const g of gs) groupTotals.set(g, (groupTotals.get(g) ?? 0) + n);
    for (const x of xs)
      for (const g of gs) {
        const k = x + "\u0000" + g;
        cells.set(k, (cells.get(k) ?? 0) + n);
      }
  }
  // "No <field>" only where something falls under it.
  const used = (
    hs: Projects.Heading[],
    totals: Map<string, number>,
  ): Projects.Heading[] => hs.filter((h) => h.key !== NONE || totals.has(NONE));
  const allX =
    xField === undefined ? [] : used(headingsOf(xField, items, now), xTotals);
  const allGroups =
    groupField === undefined
      ? [
          heading(
            ALL,
            sumField === undefined ? "Count" : "Sum of " + sumField.name,
          ),
        ]
      : used(headingsOf(groupField, items, now), groupTotals);
  const x = allX.slice(0, Projects.MAX_CHART_KEYS);
  const groups = allGroups.slice(0, Projects.MAX_CHART_KEYS);
  return {
    x,
    groups,
    values: x.map((h) =>
      groups.map((g) => cells.get(h.key + "\u0000" + g.key) ?? 0),
    ),
    more: {
      x: allX.length - x.length,
      groups: allGroups.length - groups.length,
    },
    total,
    filterErrors: errors,
  };
}

export type { ChartInput, GridInput };
export {
  chart,
  datesGuessed,
  grid,
  headingsOf,
  keysOf,
  roadmap,
  sorted,
  viewItems,
};
