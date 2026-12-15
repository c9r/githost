/**
 * Lists that are longer than one page (docs/contributing/ui.md, "Long lists"): what a page knows
 * about a list's size and where its other pages are, read from the API's answer, never by reading
 * more pages. A page reads one API page of a list (the budget: tests/web/budget.ts), so a count it
 * shows is either exact (the API said so, or this is the last page) or a lower bound it says
 * plainly ("100+").
 */

/** A list's size: exact, or at least `n`. */
export interface Tally {
  n: number;
  exact: boolean;
}

export const exactly = (n: number): Tally => ({ n, exact: true });
export const atLeast = (n: number): Tally => ({ n, exact: false });

const fmt = new Intl.NumberFormat("en-US");

/** "1,284", or "100+" for a lower bound. */
export function tallyText(t: Tally): string {
  return t.exact ? fmt.format(t.n) : `${fmt.format(t.n)}+`;
}

/** What a screen reader hears: "1,284", or "at least 100". */
export function tallySpoken(t: Tally): string {
  return t.exact ? fmt.format(t.n) : `at least ${fmt.format(t.n)}`;
}

/** "128 members", "1 member", "100+ members". `many` defaults to `one` + "s". */
export function tallyWords(t: Tally, one: string, many = `${one}s`): string {
  return `${tallyText(t)} ${t.exact && t.n === 1 ? one : many}`;
}

/** The rels of a `Link` header (GitHub's: next, prev, first, last), as URLs. */
export function linkRels(link: string | null | undefined): Map<string, URL> {
  const out = new Map<string, URL>();
  for (const m of (link ?? "").matchAll(/<([^>]*)>\s*;\s*rel="([^"]+)"/g)) {
    for (const rel of m[2]!.split(/\s+/))
      out.set(rel, new URL(m[1]!, "http://x"));
  }
  return out;
}

/** One API page of a list, and what its answer says about the rest. */
export interface Paged<T> {
  items: T[];
  /** The page asked for (1-based); 1 when the list pages by key. */
  page: number;
  perPage: number;
  /** The next page's number, or null. */
  next: number | null;
  /** The next page's `after` key, for a list that pages by key; else null. */
  after: string | null;
  /** The last page's number when the API says it. */
  last: number | null;
  /** The list's size: exact when the API counts it (x-total-count) or this page is the last. */
  total: Tally;
}

/**
 * The page from an answer's items and headers. The total, from best to least: x-total-count; the
 * items so far when there's no next; past the last page but one when `last` is given; else past
 * this page ("100+").
 */
export function paged<T>(
  items: T[],
  headers: Headers | { get(name: string): string | null },
  page: number,
  perPage: number,
): Paged<T> {
  const rels = linkRels(headers.get("link"));
  const num = (rel: string) => {
    const v = Number(rels.get(rel)?.searchParams.get("page") ?? NaN);
    return Number.isInteger(v) && v > 0 ? v : null;
  };
  const nextUrl = rels.get("next");
  const after = nextUrl?.searchParams.get("after") ?? null;
  const next =
    nextUrl === undefined
      ? null
      : (num("next") ?? (after !== null ? page + 1 : null));
  // An empty page after the first is past the end: it says nothing about how many came before.
  const pastEnd = nextUrl === undefined && items.length === 0 && page > 1;
  const last = num("last") ?? (nextUrl === undefined && !pastEnd ? page : null);
  const counted = Number(headers.get("x-total-count") ?? NaN);
  const before = (page - 1) * perPage;
  const total =
    Number.isInteger(counted) && counted >= 0
      ? exactly(counted)
      : pastEnd
        ? atLeast(0)
        : nextUrl === undefined
          ? exactly(before + items.length)
          : last !== null && last > page
            ? atLeast((last - 1) * perPage)
            : atLeast(before + items.length);
  return { items, page, perPage, next, after, last, total };
}

/** A positive page number from a query parameter (`?page=3`), else 1. */
/** A whole number at least 0 from the query (`timeline_from`), or null when absent or not one. */
export function intParam(url: URL, name: string): number | null {
  const v = url.searchParams.get(name) ?? "";
  return /^\d{1,9}$/.test(v) ? Number(v) : null;
}

export function pageParam(url: URL, name = "page"): number {
  const v = Number(url.searchParams.get(name) ?? 1);
  return Number.isInteger(v) && v >= 1 && v <= 100_000 ? v : 1;
}

/** This page's URL with `name` set to `value` (dropped for page 1 and for null), keeping the rest. */
export function withParam(
  url: URL,
  name: string,
  value: string | number | null,
  hash?: string,
): string {
  const u = new URL(url);
  if (value === null || value === 1 || value === "1" || value === "")
    u.searchParams.delete(name);
  else u.searchParams.set(name, String(value));
  return `${u.pathname}${u.search}${hash !== undefined ? `#${hash}` : ""}`;
}

/**
 * The page numbers a numbered pager shows: the first, the last, and one either side of the
 * current, with null for a gap ("…"): "1 … 4 5 6 … 12", narrow enough for a phone. `last` null:
 * only what's known.
 */
export function pageWindow(
  current: number,
  last: number | null,
): (number | null)[] {
  const end = last ?? current + 1;
  const want = new Set<number>([1, end]);
  for (let i = current - 1; i <= current + 1; i++) want.add(i);
  const pages = [...want]
    .filter((n) => n >= 1 && n <= end && (last !== null || n <= current + 1))
    .sort((a, b) => a - b);
  const out: (number | null)[] = [];
  for (const n of pages) {
    const prev = out.at(-1);
    if (typeof prev === "number" && n - prev === 2) out.push(n - 1);
    else if (typeof prev === "number" && n - prev > 2) out.push(null);
    out.push(n);
  }
  return out;
}

/**
 * A list inside a page, cut in the middle (MoreRow): its first page, the slice `at` that Load more
 * opened (none at first), and its last page, with how many are hidden between. Reads page 1, then
 * the slice and the last page together: at most three reads, whatever the list's length. A list
 * that doesn't say its last page (one paged by key) has no tail: the first page, the slice, more.
 */
export interface MoreWindow<T> {
  head: T[];
  /** Between the first page and the slice (a slice opened without JavaScript): how many, and the page before the slice. */
  earlier: { n: Tally; page: number } | null;
  /** The slice Load more opened, marked `data-more-chunk` when rendered. */
  chunk: T[];
  /** After the slice (or the first page): how many are hidden, and the page that loads next. */
  more: { n: Tally | null; page: number } | null;
  tail: T[];
  total: Tally;
}

export async function moreWindow<T>(
  read: (page: number) => Promise<Paged<T>>,
  at: number,
): Promise<MoreWindow<T>> {
  const first = await read(1);
  const none = { earlier: null, chunk: [], more: null, tail: [] };
  if (first.next === null)
    return { head: first.items, ...none, total: first.total };
  const per = first.perPage;
  const last = first.last;
  if (last === null) {
    // Paged by key: no tail, and the slice is the next page only.
    const slice = at > 1 ? await read(at) : null;
    const shown = first.items.length + (slice?.items.length ?? 0);
    const end = slice ?? first;
    return {
      head: first.items,
      earlier:
        slice !== null && at > 2
          ? { n: atLeast((at - 2) * per), page: at - 1 }
          : null,
      chunk: slice?.items ?? [],
      more:
        end.next !== null
          ? {
              n: first.total.exact ? exactly(first.total.n - shown) : null,
              page: end.page + 1,
            }
          : null,
      tail: [],
      total: first.total,
    };
  }
  const want = at > 1 && at < last ? at : null;
  const [slice, tail] = await Promise.all([
    want !== null ? read(want) : Promise.resolve(null),
    read(last),
  ]);
  const total = first.total.exact
    ? first.total
    : exactly((last - 1) * per + tail.items.length);
  const sliceEnd = want ?? 1;
  const hiddenAfter = Math.max(0, (last - 1 - sliceEnd) * per);
  return {
    head: first.items,
    earlier:
      want !== null && want > 2
        ? { n: exactly((want - 2) * per), page: want - 1 }
        : null,
    chunk: slice?.items ?? [],
    more:
      hiddenAfter > 0 ? { n: exactly(hiddenAfter), page: sliceEnd + 1 } : null,
    tail: tail.items,
    total,
  };
}

/** The sidebar menus' filters from the page's URL (`labels_q`, `milestones_q`, `assignees_q`). */
export function menuQuery(url: URL): {
  labels: string;
  milestones: string;
  assignees: string;
} {
  const q = (k: string) =>
    (url.searchParams.get(`${k}_q`) ?? "").trim().slice(0, 100);
  return {
    labels: q("labels"),
    milestones: q("milestones"),
    assignees: q("assignees"),
  };
}

/** Sidebar's `menus`: each list's size (from its page) and the filter in force. */
export function menusOf(
  lists: Record<
    "labels" | "milestones" | "assignees",
    {
      items: unknown[];
      page: number;
      next: number | null;
      last: number;
      total?: number;
    }
  >,
  q: { labels: string; milestones: string; assignees: string },
): Record<"labels" | "milestones" | "assignees", { total: Tally; q: string }> {
  const one = (k: "labels" | "milestones" | "assignees") => ({
    total: fromList(lists[k], 100).total,
    q: q[k],
  });
  return {
    labels: one("labels"),
    milestones: one("milestones"),
    assignees: one("assignees"),
  };
}

/** A ListPage (lib/collab.ts `list()`, page numbers from Link) as a Paged, with its total. */
export function fromList<T>(
  l: {
    items: T[];
    page: number;
    next: number | null;
    last: number;
    total?: number;
  },
  perPage: number,
): Paged<T> {
  const before = (l.page - 1) * perPage;
  return {
    items: l.items,
    page: l.page,
    perPage,
    next: l.next,
    after: null,
    // collab's ListPage says last = page when the Link has no last: unknown, unless there's no next.
    last: l.next !== null && l.last <= l.page ? null : l.last,
    total:
      l.total !== undefined
        ? exactly(l.total)
        : l.next === null
          ? exactly(before + l.items.length)
          : l.last > l.page
            ? atLeast((l.last - 1) * perPage)
            : atLeast(before + l.items.length),
  };
}

/**
 * Where a page of a list read forward by key starts (a Tenant's members or teams by id, an owner's
 * agents by name): `after`, the key this page starts after (null for the first), and `trail`, the
 * `after` of each page before it but the first, so Previous can step back over keys the list can't
 * read backward. Both are in the URL (`?after=`, `?trail=a,b`).
 */
export interface KeyAt {
  after: string | null;
  trail: string[];
}

/** The most pages back a trail keeps: past it, Previous goes back no further than its start. */
const TRAIL_MAX = 200;

/** An id key: a positive whole number. */
export const idKey = (k: string): boolean => /^[1-9]\d{0,14}$/.test(k);
/** A login key: the Tenant's members-by-login cursor, `<accountId>:<lowercased login>`. */
export const loginKey = (k: string): boolean =>
  /^\d{1,15}:[a-z0-9._/-]{0,100}$/.test(k);
/** A name key: an agent's name (letters, digits, `.`, `_`, `-`), never a comma. */
export const nameKey = (k: string): boolean =>
  /^[A-Za-z0-9._-]{1,100}$/.test(k);

/**
 * The page `url` asks for, its keys checked by `valid`: one that isn't a key is left out. `list`
 * names the list's own parameters (`<list>after`, `<list>trail`) where a page has several.
 */
export function keyAt(
  url: URL,
  valid: (k: string) => boolean = idKey,
  list = "",
): KeyAt {
  const a = url.searchParams.get(`${list}after`) ?? "";
  const after = valid(a) ? a : null;
  const trail = (url.searchParams.get(`${list}trail`) ?? "")
    .split(",")
    .filter(valid)
    .slice(-TRAIL_MAX);
  return { after, trail: after === null ? [] : trail };
}

/**
 * The Previous and Next links of a page read by key (`next`: the key the next page starts after),
 * for the list `list` names (keyAt).
 */
export function keyLinks(
  url: URL,
  at: KeyAt,
  next: string | null,
  list = "",
): { previous: string | undefined; next: string | undefined } {
  const to = (after: string | null, trail: string[]): string => {
    const u = new URL(url);
    u.searchParams.delete("page");
    if (after === null) u.searchParams.delete(`${list}after`);
    else u.searchParams.set(`${list}after`, after);
    if (trail.length === 0) u.searchParams.delete(`${list}trail`);
    else u.searchParams.set(`${list}trail`, trail.join(","));
    return `${u.pathname}${u.search}`;
  };
  return {
    previous:
      at.after === null
        ? undefined
        : to(at.trail.at(-1) ?? null, at.trail.slice(0, -1)),
    next:
      next === null
        ? undefined
        : to(next, at.after === null ? [] : [...at.trail, at.after]),
  };
}

/** This page's own `after` and `trail` (for the list `list` names), as a query to keep on links that stay on it. */
export function keyQuery(at: KeyAt, list = ""): Record<string, string> {
  const q: Record<string, string> = {};
  if (at.after !== null) q[`${list}after`] = at.after;
  if (at.trail.length > 0) q[`${list}trail`] = at.trail.join(",");
  return q;
}
