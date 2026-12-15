// A list read forward by an opaque cursor (repo's issues and pull requests), paged as the
// gateway's numbered lists were: Newer steps back one page and Newest shows from the third page.
// The cursor can't be read backward, so the URL carries the cursors of the pages before this one
// (`?cursor=` and `?trail=` repeated, oldest first), as web-account's keyAt does for numeric keys.

/**
 * The most pages back a trail keeps (the URL stays short): past it, the trail holds the 50 pages
 * before this one, so Newer walks back those 50 and then to the first page.
 */
const TRAIL_MAX = 50;

/** A cursor as repo hands it out: short, printable, no spaces. */
const CURSOR = /^[\w.:=-]{1,100}$/;

export interface CursorAt {
  /** This page's cursor; undefined for the first page. */
  readonly cursor: string | undefined;
  /** The cursors of the pages before this one but the first, oldest first. */
  readonly trail: readonly string[];
}

export function cursorAt(url: URL): CursorAt {
  const c = url.searchParams.get("cursor") ?? "";
  if (!CURSOR.test(c)) return { cursor: undefined, trail: [] };
  const trail = url.searchParams
    .getAll("trail")
    .filter((t) => CURSOR.test(t))
    .slice(-TRAIL_MAX);
  return { cursor: c, trail };
}

/**
 * The cursor-mode Pagination links (Newest, Newer, Older) of a page, from `href`, the list's own
 * URL for a cursor and its trail. Newest shows from the third page, as it did with page numbers.
 */
export function cursorLinks(
  at: CursorAt,
  next: string | null,
  href: (cursor: string | undefined, trail: readonly string[]) => string,
): {
  newest: string | undefined;
  newer: string | undefined;
  older: string | undefined;
} {
  const first = at.cursor === undefined;
  return {
    newest: !first && at.trail.length > 0 ? href(undefined, []) : undefined,
    newer: first ? undefined : href(at.trail.at(-1), at.trail.slice(0, -1)),
    older:
      next === null
        ? undefined
        : href(next, first ? [] : [...at.trail, at.cursor]),
  };
}

/** `path` with the cursor and its trail added to its query. */
export function withCursor(
  path: string,
  cursor: string | undefined,
  trail: readonly string[],
): string {
  if (cursor === undefined) return path;
  const q = new URLSearchParams([
    ["cursor", cursor],
    ...trail.map((t): [string, string] => ["trail", t]),
  ]);
  return `${path}${path.includes("?") ? "&" : "?"}${q}`;
}
