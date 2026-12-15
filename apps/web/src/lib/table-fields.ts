/**
 * The table's fields: what each column shows, how it sorts and whether it groups. The table, the
 * Display menu's field list and the column heads' menus all read this one registry, so a field the
 * board read starts carrying (`start`, number fields) is a row added here.
 *
 * URL: `fields=title,state,…` (in order; absent: the defaults) and `sort=key` or `sort=-key`
 * (descending; absent: priority, the board's own order).
 */
import type { Card } from "./record";

export type FieldKey =
  | "title"
  | "state"
  | "assignees"
  | "labels"
  | "progress"
  | "due"
  | "project"
  | "parent"
  | "updated";
export type Field = {
  key: FieldKey;
  label: string;
  /** Groups by it (Display › Group, and "Group by this" in its menu): the Group value it maps to. */
  group?: "state" | "assignee" | "project" | "parent";
  /** Sorts by it: a comparable value, null last whichever way. */
  sort?: (k: Card, ctx: SortContext) => string | number | null;
  /** Right-aligned figures. */
  numeric?: boolean;
};
export type SortContext = { stateIndex: Map<string | null, number> };

const lower = (s: string) => s.toLowerCase();
export const FIELDS: readonly Field[] = [
  { key: "title", label: "Title", sort: (k) => lower(k.title) },
  {
    key: "state",
    label: "State",
    group: "state",
    sort: (k, c) => c.stateIndex.get(k.column) ?? null,
  },
  {
    key: "assignees",
    label: "Assignees",
    group: "assignee",
    sort: (k) =>
      k.assignees[0] !== undefined
        ? lower(k.assignees[0].replace(/^@/, ""))
        : null,
  },
  {
    key: "labels",
    label: "Labels",
    sort: (k) => (k.labels[0] !== undefined ? lower(k.labels[0]) : null),
  },
  {
    key: "progress",
    label: "Progress",
    numeric: true,
    sort: (k) =>
      k.children !== null && k.children.total > 0
        ? k.children.closed / k.children.total
        : null,
  },
  { key: "due", label: "Due", sort: (k) => k.due },
  {
    key: "project",
    label: "Project",
    group: "project",
    sort: (k) => lower(k.project),
  },
  {
    key: "parent",
    label: "Goal",
    group: "parent",
    sort: (k) =>
      k.parent !== null ? lower(k.parent.title ?? k.parent.path) : null,
  },
  { key: "updated", label: "Updated", sort: (k) => k.updated },
];
const BY = new Map(FIELDS.map((f) => [f.key, f]));
export const fieldOf = (key: string): Field | undefined =>
  BY.get(key as FieldKey);

/** GitHub's default columns, less linked pull requests (issue files have none yet). */
export const DEFAULT_FIELDS: readonly FieldKey[] = [
  "title",
  "state",
  "assignees",
  "labels",
  "progress",
  "due",
  "project",
  "updated",
];

/**
 * The columns a view shows when it hasn't chosen: the defaults, less the field it's grouped by (each
 * group's head already says it). Choosing (Display › Fields, or `fields=`) shows it again.
 */
export const defaultFields = (group: string): FieldKey[] =>
  DEFAULT_FIELDS.filter(
    (k) => fieldOf(k)?.group === undefined || fieldOf(k)?.group !== group,
  );

/** `fields=`: known keys, each once, title always first (a row needs its name); null when unset. */
export function fieldsOf(raw: string | null): FieldKey[] | null {
  if (raw === null || raw.trim() === "") return null;
  const seen = new Set<FieldKey>(["title"]);
  for (const k of raw.split(",")) {
    const f = fieldOf(k.trim());
    if (f !== undefined) seen.add(f.key);
  }
  return [...seen];
}
export const sameFields = (a: readonly FieldKey[], b: readonly FieldKey[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/** `sort=`: priority, or a sortable field, `-` first for descending. */
export type SortBy = { key: "priority" | FieldKey; desc: boolean };
export function sortOf(raw: string | null): SortBy {
  const desc = raw?.startsWith("-") ?? false;
  const key = (raw ?? "").replace(/^-/, "");
  const f = fieldOf(key);
  return f?.sort !== undefined
    ? { key: f.key, desc }
    : { key: "priority", desc: false };
}
/** How a field's sort reads, either way: dates earliest or latest first, words A to Z. */
export const sortWords = (k: FieldKey, desc: boolean): string =>
  k === "due" || k === "updated"
    ? desc
      ? "Latest first"
      : "Earliest first"
    : k === "progress"
      ? desc
        ? "Most done first"
        : "Least done first"
      : k === "state"
        ? desc
          ? "Last state first"
          : "Board order"
        : desc
          ? "Z to A"
          : "A to Z";
export const sortParam = (s: SortBy): string | null =>
  s.key === "priority" ? null : `${s.desc ? "-" : ""}${s.key}`;

/** Cards in the sort's order; ties keep the board's order. */
export function sortCards(
  cards: Card[],
  s: SortBy,
  order: Map<string, number>,
  ctx: SortContext,
): Card[] {
  const by = [...cards];
  const f = s.key === "priority" ? undefined : fieldOf(s.key);
  const rank = (a: Card, b: Card) =>
    (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0);
  if (f?.sort === undefined) return by.sort(rank);
  const val = f.sort;
  return by.sort((a, b) => {
    const x = val(a, ctx);
    const y = val(b, ctx);
    if (x === null || y === null)
      return x === y ? rank(a, b) : x === null ? 1 : -1;
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c !== 0 ? (s.desc ? -c : c) : rank(a, b);
  });
}
