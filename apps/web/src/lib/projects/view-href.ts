// A Project view's address (program projects/design/projects-ux/VIEWS.md, "Layout contract"): the
// view's path, `/orgs/:org/projects/:n/views/:v` or `/users/:user/projects/:n/views/:v`, and the
// overrides of the saved view that ride its query, GitHub's "Unsaved changes":
//
//   filter=<query>                       the filter, as typed ("" clears the saved one)
//   sort=<fieldId>:asc|desc[,…]          the sort, in order
//   group=<fieldId>|none                 the row grouping, or none
//   columns=<fieldId>                    a board's columns
//   layout=table|board                   the layout
//
// and `more=<group>:<column>:<after>`, one cell's "Load more", which is never an unsaved change.
// A parameter that doesn't parse is left out, as if it weren't there: the saved view applies.

import {
  MAX_PER_CELL,
  type GridQuery,
  type SortDirection,
  type ViewSort,
  type ViewVal,
} from "@githost/repo/projects";

/** The layouts this increment draws (a roadmap comes with roadmap-ux's RoadmapLayout). */
export type DrawnLayout = "table" | "board";

/** What the address changes of the saved view; undefined: the view's own. */
export interface ViewOverrides {
  readonly filter: string | undefined;
  readonly sortBy: readonly ViewSort[] | undefined;
  /** [] turns the view's grouping off (`group=none`). */
  readonly groupBy: readonly number[] | undefined;
  readonly verticalGroupBy: readonly number[] | undefined;
  readonly layout: DrawnLayout | undefined;
}

/** One cell's next page: the group and column it's in, and the cursor its last page gave. */
export interface MoreCell {
  readonly group: string;
  readonly column: string;
  readonly after: string;
}

export interface ViewHref {
  /** The view's path, without a query. */
  readonly base: string;
  readonly overrides: ViewOverrides;
  /** The cell whose next page this address asks for; undefined for none. */
  readonly more: MoreCell | undefined;
  /** Whether any override applies: "Unsaved changes". */
  readonly unsaved: boolean;
  /** This view with `partial` changed and the other overrides kept (`undefined` drops one). */
  with(partial: Partial<ViewOverrides>): string;
  /** The view as saved: every override dropped (Discard). */
  saved(): string;
  /** This address with one cell's next page asked for (Load more). */
  loadMore(cell: MoreCell): string;
  /** The same address with the overrides that equal the saved view dropped: they change nothing. */
  settled(view: ViewVal): ViewHref;
  /** The Grid's query for this address's first page. */
  query(): GridQuery;
  /** The Grid's query for the cell `more` names, undefined for none. */
  moreQuery(): GridQuery | undefined;
}

/** A cell's first page (VIEWS.md: "each cell its first perCell rows"). */
export const PER_CELL = 25;

const fieldId = (s: string): number | undefined =>
  /^[1-9]\d{0,9}$/.test(s) ? Number(s) : undefined;

function sortOf(v: string | null): readonly ViewSort[] | undefined {
  if (v === null || v === "") return undefined;
  const out: ViewSort[] = [];
  for (const part of v.split(",")) {
    const [f = "", d = ""] = part.split(":");
    const id = fieldId(f);
    if (id === undefined || (d !== "asc" && d !== "desc")) return undefined;
    const direction: SortDirection = d;
    out.push({ fieldId: id, direction });
  }
  return out;
}

function groupOf(v: string | null): readonly number[] | undefined {
  if (v === null) return undefined;
  if (v === "none") return [];
  const id = fieldId(v);
  return id === undefined ? undefined : [id];
}

function columnsOf(v: string | null): readonly number[] | undefined {
  if (v === null) return undefined;
  const id = fieldId(v);
  return id === undefined ? undefined : [id];
}

function layoutOf(v: string | null): DrawnLayout | undefined {
  return v === "table" || v === "board" ? v : undefined;
}

/** `<group>:<column>:<after>`: a column's key and a cursor hold no ":", a group's may (a text value's). */
function moreOf(v: string | null): MoreCell | undefined {
  if (v === null) return undefined;
  const parts = v.split(":");
  if (parts.length < 3) return undefined;
  const after = parts.at(-1) ?? "";
  const column = parts.at(-2) ?? "";
  const group = parts.slice(0, -2).join(":");
  if (after === "" || column === "" || group === "") return undefined;
  return { group, column, after };
}

const sortKey = (sorts: readonly ViewSort[]): string =>
  sorts.map((s) => String(s.fieldId) + ":" + s.direction).join(",");

const sameSort = (a: readonly ViewSort[], b: readonly ViewSort[]): boolean =>
  sortKey(a) === sortKey(b);

const sameIds = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

function search(o: ViewOverrides, more: MoreCell | undefined): string {
  const p = new URLSearchParams();
  if (o.filter !== undefined) p.set("filter", o.filter);
  if (o.layout !== undefined) p.set("layout", o.layout);
  if (o.groupBy !== undefined)
    p.set("group", o.groupBy.length === 0 ? "none" : o.groupBy.join(","));
  if (o.verticalGroupBy !== undefined && o.verticalGroupBy.length > 0)
    p.set("columns", o.verticalGroupBy.join(","));
  if (o.sortBy !== undefined && o.sortBy.length > 0)
    p.set("sort", sortKey(o.sortBy));
  if (more !== undefined)
    p.set("more", more.group + ":" + more.column + ":" + more.after);
  const q = p.toString();
  return q === "" ? "" : "?" + q;
}

function make(
  base: string,
  o: ViewOverrides,
  more: MoreCell | undefined,
): ViewHref {
  const gridQuery = (page: GridQuery["page"], perCell: number): GridQuery => ({
    layout: o.layout ?? null,
    filter: o.filter ?? null,
    sortBy: o.sortBy ?? null,
    groupBy: o.groupBy ?? null,
    verticalGroupBy: o.verticalGroupBy ?? null,
    perCell,
    page,
    slice: null,
  });
  return {
    base,
    overrides: o,
    more,
    unsaved:
      o.filter !== undefined ||
      o.sortBy !== undefined ||
      o.groupBy !== undefined ||
      o.verticalGroupBy !== undefined ||
      o.layout !== undefined,
    with: (partial) => base + search({ ...o, ...partial }, undefined),
    saved: () => base,
    loadMore: (cell) => base + search(o, cell),
    settled: (view) =>
      make(
        base,
        {
          filter: o.filter === (view.filter ?? "") ? undefined : o.filter,
          sortBy:
            o.sortBy !== undefined && sameSort(o.sortBy, view.sortBy)
              ? undefined
              : o.sortBy,
          groupBy:
            o.groupBy !== undefined && sameIds(o.groupBy, view.groupBy)
              ? undefined
              : o.groupBy,
          verticalGroupBy:
            o.verticalGroupBy !== undefined &&
            sameIds(o.verticalGroupBy, view.verticalGroupBy)
              ? undefined
              : o.verticalGroupBy,
          layout: o.layout === view.layout ? undefined : o.layout,
        },
        more,
      ),
    query: () => gridQuery({ groups: { after: null } }, PER_CELL),
    // A cell's next page holds as many as a page may: Load more is a reload, so each one counts.
    moreQuery: () =>
      more === undefined ? undefined : gridQuery({ cell: more }, MAX_PER_CELL),
  };
}

/** The address of the page at `url`: its path is the view's, its query the overrides. */
export function viewHref(url: URL): ViewHref {
  const p = url.searchParams;
  return make(
    url.pathname.replace(/\/+$/, ""),
    {
      filter: p.get("filter") ?? undefined,
      sortBy: sortOf(p.get("sort")),
      groupBy: groupOf(p.get("group")),
      verticalGroupBy: columnsOf(p.get("columns")),
      layout: layoutOf(p.get("layout")),
    },
    moreOf(p.get("more")),
  );
}
