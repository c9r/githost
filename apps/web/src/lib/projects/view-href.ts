// A Project view's address (program projects/design/projects-ux/VIEWS.md, "Layout contract"): the
// view's path, `/orgs/:org/projects/:n/views/:v` or `/users/:user/projects/:n/views/:v`, and the
// overrides of the saved view that ride its query, GitHub's "Unsaved changes":
//
//   filter=<query>                       the filter, as typed ("" clears the saved one)
//   sort=<fieldId>:asc|desc[,…]|none     the sort, in order, or none (the Project's own order)
//   group=<fieldId>|none                 the row grouping, or none
//   columns=<fieldId>                    a board's columns
//   layout=table|board|roadmap           the layout
//   fields=<fieldId>,…|none              the fields it shows, in order (a table's columns, a card's lines)
//   zoom=month|quarter|year              a roadmap's zoom
//   start=<fieldId>, target=<fieldId>    a roadmap's date fields (a date or an iteration field)
//   markers=milestone,iteration:<id>,date:<id>|none   a roadmap's markers
//   slice=<fieldId>|none                 the field the slice panel lists
//   sums=count,<fieldId>,…|none          what a heading sums: the count, number fields
//
// and four that are never unsaved changes: `value=<key>`, the slice panel's value shown;
// `groups=<after>`, a later page of groups; `more=<group>:<column>:<after>`, one cell's "Load more",
// and `at=YYYY-MM-DD`, the day a roadmap's window is drawn around (Today and ‹ › move it; never saved).
// A parameter that doesn't parse is left out, as if it weren't there: the saved view applies.

import {
  MAX_PER_CELL,
  ZOOMS,
  type FieldSums,
  type GridQuery,
  type RoadmapMarker,
  type RoadmapQuery,
  type RoadmapZoom,
  type SortDirection,
  type ViewSort,
  type ViewVal,
} from "@githost/repo/projects";

/** The layouts a view draws. */
export type DrawnLayout = "table" | "board" | "roadmap";

/** What the address changes of the saved view; undefined: the view's own. */
export interface ViewOverrides {
  readonly filter: string | undefined;
  readonly sortBy: readonly ViewSort[] | undefined;
  /** [] turns the view's grouping off (`group=none`). */
  readonly groupBy: readonly number[] | undefined;
  readonly verticalGroupBy: readonly number[] | undefined;
  readonly layout: DrawnLayout | undefined;
  /** The fields shown, in order; undefined: the view's own. */
  readonly visibleFields: readonly number[] | undefined;
  /** The field sliced by, null for none; undefined: the view's own. */
  readonly sliceBy: number | null | undefined;
  readonly fieldSums: FieldSums | undefined;
  /** The slice's value shown (a heading's key): carried, never an unsaved change, never saved. */
  readonly sliceValue: string | undefined;
  /** A roadmap's settings (the view's `roadmap`), field by field. */
  readonly zoom: RoadmapZoom | undefined;
  readonly startField: number | undefined;
  readonly targetField: number | undefined;
  readonly markers: readonly RoadmapMarker[] | undefined;
  /** The day a roadmap's window is drawn around: carried, never an unsaved change, never saved. */
  readonly at: string | undefined;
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
  /** The page of groups it shows, the cursor the page before gave; undefined for the first. */
  readonly groups: string | undefined;
  /** Whether any override applies: "Unsaved changes". */
  readonly unsaved: boolean;
  /**
   * This view with `partial` changed and the other overrides kept (`undefined` drops one). The page
   * of groups is kept too, unless the change is to which groups there are.
   */
  with(partial: Partial<ViewOverrides>): string;
  /** The view as saved: every override dropped (Discard). */
  saved(): string;
  /** This address with one cell's next page asked for (Load more). */
  loadMore(cell: MoreCell): string;
  /** This address at the page of groups `after` begins; undefined for the first page. */
  groupsAt(after: string | undefined): string;
  /** The same address with the overrides that equal the saved view dropped: they change nothing. */
  settled(view: ViewVal): ViewHref;
  /** The Grid's query for this address's first page. */
  query(): GridQuery;
  /** The Grid's query for the cell `more` names, undefined for none. */
  moreQuery(): GridQuery | undefined;
  /** The roadmap read's query for its first page: the Grid's, with the date fields and the window its milestones are listed for. */
  roadmapQuery(window: RoadmapWindow): RoadmapQuery;
  /** The roadmap read's query for the group `more` names (its column "all"), undefined for none. */
  roadmapMoreQuery(window: RoadmapWindow): RoadmapQuery | undefined;
}

/** The days a roadmap lists its milestones for (YYYY-MM-DD, inclusive). */
export interface RoadmapWindow {
  readonly from: string;
  readonly to: string;
}

/** A cell's first page (VIEWS.md: "each cell its first perCell rows"). */
export const PER_CELL = 25;

const fieldId = (s: string): number | undefined =>
  /^[1-9]\d{0,9}$/.test(s) ? Number(s) : undefined;

function sortOf(v: string | null): readonly ViewSort[] | undefined {
  if (v === null || v === "") return undefined;
  if (v === "none") return [];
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

function fieldsOf(v: string | null): readonly number[] | undefined {
  if (v === null || v === "") return undefined;
  if (v === "none") return [];
  const ids = v.split(",").map(fieldId);
  return ids.some((id) => id === undefined)
    ? undefined
    : [...new Set(ids as number[])];
}

const valueOf = (v: string | null): string | undefined =>
  v === null || v === "" ? undefined : v;

function sliceOf(v: string | null): number | null | undefined {
  return v === null ? undefined : v === "none" ? null : fieldId(v);
}

function sumsOf(v: string | null): FieldSums | undefined {
  if (v === null || v === "") return undefined;
  if (v === "none") return { count: false, fields: [] };
  const parts = v.split(",");
  const fields = fieldsOf(parts.filter((x) => x !== "count").join(","));
  const count = parts.includes("count");
  if (fields === undefined && parts.some((x) => x !== "count"))
    return undefined;
  return { count, fields: fields ?? [] };
}

/** Sums as the address has them; "none" for none. */
const sumsKey = (s: FieldSums): string =>
  s.count || s.fields.length > 0
    ? [...(s.count ? ["count"] : []), ...s.fields].join(",")
    : "none";

function layoutOf(v: string | null): DrawnLayout | undefined {
  return v === "table" || v === "board" || v === "roadmap" ? v : undefined;
}

function zoomOf(v: string | null): RoadmapZoom | undefined {
  return ZOOMS.find((z) => z === v);
}

function markersOf(v: string | null): readonly RoadmapMarker[] | undefined {
  if (v === null) return undefined;
  if (v === "none") return [];
  const out: RoadmapMarker[] = [];
  for (const part of v.split(",")) {
    if (part === "milestone") {
      out.push({ kind: "milestone" });
      continue;
    }
    const [kind = "", f = ""] = part.split(":");
    const id = fieldId(f);
    if (id === undefined || (kind !== "iteration" && kind !== "date"))
      return undefined;
    out.push({ kind, fieldId: id });
  }
  return out;
}

const markerKey = (m: RoadmapMarker): string =>
  m.kind === "milestone" ? "milestone" : m.kind + ":" + String(m.fieldId);

const sameMarkers = (
  a: readonly RoadmapMarker[],
  b: readonly RoadmapMarker[],
): boolean => a.map(markerKey).join(",") === b.map(markerKey).join(",");

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const atOf = (v: string | null): string | undefined =>
  v !== null && DAY.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined;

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

/** A cursor as the Domain gives it (base64url). */
const cursorIn = (v: string | null): string | undefined =>
  v !== null && /^[\w-]{1,64}$/.test(v) ? v : undefined;

/** The overrides that leave a view's groups as they are, so a change to one keeps the page of groups. */
const KEEPS_GROUPS: ReadonlySet<string> = new Set<keyof ViewOverrides>([
  "visibleFields",
  "fieldSums",
  "zoom",
  "startField",
  "targetField",
  "markers",
  "at",
]);

function search(
  o: ViewOverrides,
  more: MoreCell | undefined,
  groups: string | undefined,
): string {
  const p = new URLSearchParams();
  if (o.filter !== undefined) p.set("filter", o.filter);
  if (o.layout !== undefined) p.set("layout", o.layout);
  if (o.visibleFields !== undefined)
    p.set(
      "fields",
      o.visibleFields.length === 0 ? "none" : o.visibleFields.join(","),
    );
  if (o.groupBy !== undefined)
    p.set("group", o.groupBy.length === 0 ? "none" : o.groupBy.join(","));
  if (o.verticalGroupBy !== undefined && o.verticalGroupBy.length > 0)
    p.set("columns", o.verticalGroupBy.join(","));
  if (o.sortBy !== undefined)
    p.set("sort", o.sortBy.length === 0 ? "none" : sortKey(o.sortBy));
  if (o.sliceBy !== undefined) p.set("slice", String(o.sliceBy ?? "none"));
  if (o.sliceValue !== undefined) p.set("value", o.sliceValue);
  if (o.fieldSums !== undefined) p.set("sums", sumsKey(o.fieldSums));
  if (o.zoom !== undefined) p.set("zoom", o.zoom);
  if (o.startField !== undefined) p.set("start", String(o.startField));
  if (o.targetField !== undefined) p.set("target", String(o.targetField));
  if (o.markers !== undefined)
    p.set(
      "markers",
      o.markers.length === 0 ? "none" : o.markers.map(markerKey).join(","),
    );
  if (o.at !== undefined) p.set("at", o.at);
  if (groups !== undefined) p.set("groups", groups);
  if (more !== undefined)
    p.set("more", more.group + ":" + more.column + ":" + more.after);
  const q = p.toString();
  return q === "" ? "" : "?" + q;
}

/** No overrides, with `at` kept. */
const NONE_WITH = (at: string | undefined): ViewOverrides => ({
  filter: undefined,
  sortBy: undefined,
  groupBy: undefined,
  verticalGroupBy: undefined,
  layout: undefined,
  visibleFields: undefined,
  sliceBy: undefined,
  fieldSums: undefined,
  sliceValue: undefined,
  zoom: undefined,
  startField: undefined,
  targetField: undefined,
  markers: undefined,
  at,
});

function make(
  base: string,
  o: ViewOverrides,
  more: MoreCell | undefined,
  groups: string | undefined,
): ViewHref {
  const groupsPage = { groups: { after: groups ?? null } };
  const gridQuery = (page: GridQuery["page"], perCell: number): GridQuery => ({
    layout: o.layout ?? null,
    filter: o.filter ?? null,
    sortBy: o.sortBy ?? null,
    groupBy: o.groupBy ?? null,
    verticalGroupBy: o.verticalGroupBy ?? null,
    perCell,
    page,
    slice: o.sliceValue ?? null,
    sliceBy: o.sliceBy === undefined ? null : { field: o.sliceBy },
    fieldSums: o.fieldSums ?? null,
    visibleFields: o.visibleFields ?? null,
  });
  return {
    base,
    overrides: o,
    more,
    groups,
    unsaved:
      o.filter !== undefined ||
      o.sortBy !== undefined ||
      o.groupBy !== undefined ||
      o.verticalGroupBy !== undefined ||
      o.layout !== undefined ||
      o.visibleFields !== undefined ||
      o.sliceBy !== undefined ||
      o.fieldSums !== undefined ||
      o.zoom !== undefined ||
      o.startField !== undefined ||
      o.targetField !== undefined ||
      o.markers !== undefined,
    with: (partial) =>
      base +
      search(
        { ...o, ...partial },
        undefined,
        Object.keys(partial).every((k) => KEEPS_GROUPS.has(k))
          ? groups
          : undefined,
      ),
    // Discard keeps where the roadmap is scrolled to: `at` was never a change.
    saved: () => base + search(NONE_WITH(o.at), undefined, undefined),
    loadMore: (cell) => base + search(o, cell, groups),
    groupsAt: (after) => base + search(o, undefined, after),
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
          visibleFields:
            o.visibleFields !== undefined &&
            sameIds(o.visibleFields, view.visibleFields)
              ? undefined
              : o.visibleFields,
          sliceBy: o.sliceBy === view.sliceBy ? undefined : o.sliceBy,
          fieldSums:
            o.fieldSums !== undefined &&
            sumsKey(o.fieldSums) === sumsKey(view.fieldSums)
              ? undefined
              : o.fieldSums,
          sliceValue: o.sliceValue,
          zoom: o.zoom === view.roadmap.zoom ? undefined : o.zoom,
          startField:
            o.startField === (view.roadmap.startField ?? undefined)
              ? undefined
              : o.startField,
          targetField:
            o.targetField === (view.roadmap.targetField ?? undefined)
              ? undefined
              : o.targetField,
          markers:
            o.markers !== undefined &&
            sameMarkers(o.markers, view.roadmap.markers)
              ? undefined
              : o.markers,
          at: o.at,
        },
        more,
        groups,
      ),
    query: () => gridQuery(groupsPage, PER_CELL),
    // A cell's next page holds as many as a page may: Load more is a reload, so each one counts.
    moreQuery: () =>
      more === undefined ? undefined : gridQuery({ cell: more }, MAX_PER_CELL),
    roadmapQuery: (window) => ({
      ...gridQuery(groupsPage, PER_CELL),
      startField: o.startField ?? null,
      targetField: o.targetField ?? null,
      markers: o.markers ?? null,
      window,
    }),
    roadmapMoreQuery: (window) =>
      more === undefined
        ? undefined
        : {
            ...gridQuery({ cell: more }, MAX_PER_CELL),
            startField: o.startField ?? null,
            targetField: o.targetField ?? null,
            markers: o.markers ?? null,
            window,
          },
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
      visibleFields: fieldsOf(p.get("fields")),
      sliceBy: sliceOf(p.get("slice")),
      fieldSums: sumsOf(p.get("sums")),
      sliceValue: valueOf(p.get("value")),
      zoom: zoomOf(p.get("zoom")),
      startField: fieldId(p.get("start") ?? ""),
      targetField: fieldId(p.get("target") ?? ""),
      markers: markersOf(p.get("markers")),
      at: atOf(p.get("at")),
    },
    moreOf(p.get("more")),
    cursorIn(p.get("groups")),
  );
}
