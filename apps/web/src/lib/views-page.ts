/**
 * Saved views on the Projects page (views-ux DIRECTION §1, program repository): which view the URL
 * names, what it fixes, what the URL changes on top of it, and what Save writes back.
 *
 * A view is its URL. `view=<slug>` names a saved view, and alone it means that view as saved. The
 * other keys (`layout`, `group`, `sort`, `q`) override one setting each, so a link to a view keeps
 * following it when someone edits it, and a link with overrides shares exactly what its sender saw.
 * A URL whose overrides differ from the view is a changed view: the tab shows its dot.
 *
 * Pure (types only), so node --test runs it (test/views-page.test.ts).
 */
import type { Layout, SavedView } from "../../../gateway/src/repo/views-file";
import type { Query, Token } from "../../../gateway/src/repo/view-query";
/**
 * The part of the board page's arrangement a view saves, written out here rather than imported
 * so this module and its tests stay clear of the app's runtime (board-page.ts's `Arrangement`
 * fits it).
 */
export type Arrangement = {
  view: "board" | "list" | "roadmap";
  lanes: "none" | "assignee" | "project" | "parent";
  group: "state" | "assignee" | "project" | "parent" | "none";
  /** `priority`, or a table field, either way (table-fields.ts's SortBy). */
  sort: { key: string; desc: boolean };
  /** The table's columns as chosen; null: its defaults. */
  fields: string[] | null;
  /** The board's columns left out, by state value. */
  hide: string[];
  /** The board's card fields hidden. */
  cardHide: string[];
  filters: { q: string };
  /** The roadmap's order within a group, and its zoom. */
  order: "start" | "due" | "priority";
  zoom: "month" | "quarter" | "year";
};

/** A setting the URL changed: the dot's words. */
export type Change =
  | "layout"
  | "group"
  | "sort"
  | "fields"
  | "hide"
  | "cardhide"
  | "query"
  | "zoom";

/** `sort=` as the URL writes it (table-fields.ts's sortParam): "" for priority. */
const sortText = (s: Arrangement["sort"]) =>
  s.key === "priority" ? "" : `${s.desc ? "-" : ""}${s.key}`;

/** The keys a view fixes, and the old keys that stand for them. */
const OVERRIDES = [
  "layout",
  "group",
  "sort",
  "fields",
  "hide",
  "cardhide",
  "q",
  "zoom",
  "at",
  "lanes",
  "by",
  "assignee",
  "label",
  "project",
  "due",
] as const;

/** Where a project has no views.yaml anywhere: one view, the board, unnamed in any file. */
export const BUILT_IN: SavedView = {
  name: "Board",
  slug: "board",
  layout: "board",
  query: "",
};

/** The view the URL names (`view=<slug>`), else the first. `missing` when it named one that isn't there. */
export function currentView(
  views: SavedView[],
  params: URLSearchParams,
): { view: SavedView; index: number; missing: string | null } {
  const list = views.length > 0 ? views : [BUILT_IN];
  const want = params.get("view");
  // `view=list` and `view=board` were the layout before saved views; they name a view only if one has that slug.
  const i = want !== null ? list.findIndex((v) => v.slug === want) : -1;
  if (i >= 0) return { view: list[i]!, index: i, missing: null };
  return {
    view: list[0]!,
    index: 0,
    missing: want !== null && want !== "list" && want !== "board" ? want : null,
  };
}

/** A view's settings as URL keys, the ones a URL can override. */
export function savedParams(v: SavedView): URLSearchParams {
  const p = new URLSearchParams();
  p.set("layout", v.layout);
  if (v.group !== undefined) p.set("group", v.group);
  if (v.sort !== undefined) p.set("sort", v.sort);
  if (v.fields !== undefined && v.fields.length > 0)
    p.set("fields", v.fields.join(","));
  if (v.hide !== undefined && v.hide.length > 0)
    p.set("hide", v.hide.join(","));
  if (v.cardhide !== undefined && v.cardhide.length > 0)
    p.set("cardhide", v.cardhide.join(","));
  if (v.zoom !== undefined) p.set("zoom", v.zoom);
  if (v.query !== "") p.set("q", v.query);
  return p;
}

/**
 * The view's keys with the URL's on top. A URL with the old filter keys (`assignee`, `label`, …)
 * adds them to the view's query, as arrangementOf folds them; `lanes` and `by` stand for `group`.
 */
export function mergedParams(
  v: SavedView,
  url: URLSearchParams,
): URLSearchParams {
  const p = savedParams(v);
  if (url.has("lanes") || url.has("by")) p.delete("group");
  if (url.get("view") === "list") p.set("layout", "table");
  for (const k of OVERRIDES) {
    const all = url.getAll(k);
    if (all.length > 0) p.set(k, all[0]!);
  }
  return p;
}

/** One setting's value in a form two arrangements compare by, defaults written out. */
const settings = (a: Arrangement) => ({
  layout: layoutOf(a),
  group: a.view === "board" ? a.lanes : a.group,
  sort: a.view === "roadmap" ? a.order : sortText(a.sort),
  fields: a.fields?.join(",") ?? "",
  hide: a.hide.join(","),
  cardhide: a.cardHide.join(","),
  q: a.filters.q.trim(),
  zoom: a.view === "roadmap" ? a.zoom : "",
});
/** The arrangement's layout as views.yaml and the URL name it (the page's "list" is the table). */
const layoutOf = (a: Arrangement): Layout =>
  a.view === "list" ? "table" : a.view;
const KEYS = [
  "layout",
  "group",
  "sort",
  "fields",
  "hide",
  "cardhide",
  "q",
  "zoom",
] as const;

/**
 * The URL for an arrangement, as overrides on top of a saved view: `view=<slug>` (left out for
 * the first view, the page's own address), then each setting that differs from the view's.
 */
export function viewQuery(
  view: SavedView,
  first: boolean,
  saved: Arrangement,
  next: Arrangement,
): [string, string][] {
  const out: [string, string][] = first ? [] : [["view", view.slug]];
  const a = settings(saved);
  const b = settings(next);
  // An empty value says "the default" (no grouping, priority, the table's own columns, none hidden).
  for (const k of KEYS) if (a[k] !== b[k]) out.push([k, b[k]]);
  return out;
}

/** Has the URL changed the view? Which settings, for the dot's words. */
export function changes(saved: Arrangement, now: Arrangement): Change[] {
  const a = settings(saved);
  const b = settings(now);
  return KEYS.filter((k) => a[k] !== b[k]).map((k) =>
    k === "q" ? "query" : k,
  );
}

/**
 * What Save writes for the view: the arrangement's settings, defaults left out. A view that isn't
 * a roadmap now keeps the zoom it had, for when it is one again.
 */
export function settingsToSave(
  view: SavedView,
  a: Arrangement,
): Omit<SavedView, "slug" | "name"> {
  const out: Omit<SavedView, "slug" | "name"> = {
    layout: layoutOf(a),
    query: a.filters.q.trim(),
  };
  // Each layout's own defaults are no choice at all: the board ungrouped, the table by state and
  // priority, the roadmap by goal and start at month zoom. `at` is where you are, never saved.
  const group =
    a.view === "board"
      ? a.lanes !== "none"
        ? a.lanes
        : undefined
      : a.view === "list"
        ? a.group !== "state"
          ? a.group
          : undefined
        : a.group !== "parent"
          ? a.group
          : undefined;
  if (group !== undefined) out.group = group;
  const sort = sortText(a.sort);
  if (a.view === "list" && sort !== "") out.sort = sort;
  if (a.view === "roadmap" && a.order !== "start") out.sort = a.order;
  if (a.fields !== null) out.fields = a.fields;
  if (a.hide.length > 0) out.hide = a.hide;
  if (a.cardHide.length > 0) out.cardhide = a.cardHide;
  if (a.view === "roadmap" && a.zoom !== "month") out.zoom = a.zoom;
  else if (a.view !== "roadmap" && view.zoom !== undefined)
    out.zoom = view.zoom;
  return out;
}

/** A view's saved settings, as Save's `was` carries them. */
export const settingsOf = (v: SavedView): Omit<SavedView, "slug" | "name"> => {
  const { name: _n, slug: _s, ...rest } = v;
  return rest;
};

/**
 * The flash after a view write, in words, from the commit message the redirect carries ("Save
 * view: Launch" says "Saved Launch"); anything else in `vsaid` is dropped.
 */
export function viewSaid(s: string | null): string | null {
  if (s === null || !/^(Save|Add|Rename|Move|Delete) view[^<>]{0,160}$/.test(s))
    return null;
  const m = /^(Save|Add|Rename|Move|Delete) view( left| right)?: (.+)$/.exec(s);
  if (m === null) return null;
  const [, verb, dir, rest] = m;
  switch (verb) {
    case "Save":
      return `Saved ${rest}`;
    case "Add":
      return `Added the view ${rest}`;
    case "Rename":
      return `Renamed ${rest}`;
    case "Move":
      return `Moved ${rest}${dir ?? ""}`;
    default:
      return `Deleted the view ${rest}`;
  }
}

/**
 * The query as it applied: its text without the tokens it ignored (`is:opne`), so "No issue
 * matches" quotes only what filtered.
 */
export function appliedText(q: Query): string {
  let out = q.text;
  for (const e of [...q.errors].sort((a, b) => b.start - a.start))
    out = out.slice(0, e.start) + out.slice(e.end);
  return out.replace(/\s+/g, " ").trim();
}

/**
 * The query with one strange key replaced by the key it was likely meant to be (`lable:bug` →
 * `label:bug`, `has:lable` → `has:label`): the one click "Did you mean label?" applies.
 */
export function withKeyFixed(
  text: string,
  token: Token,
  key: string,
  suggest: string,
): string {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const raw = token.raw.replace(
    new RegExp(`(^-?|[:,])${esc}(?=[:,]|$)`, "i"),
    `$1${suggest}`,
  );
  return text.slice(0, token.start) + raw + text.slice(token.end);
}
