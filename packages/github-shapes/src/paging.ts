// GitHub's list paging (docs/api/v3.md, "Pagination"): reading `page`, `per_page` and `after`, and
// writing the `Link` header. Pure: a request URL in, numbers or a header value out. A malformed
// parameter is a PagingError, which api answers as GitHub's 422.

/** A page asked for by number: `page` ≥ 1, `per_page` 1..100. */
export interface Paging {
  page: number;
  perPage: number;
}

/** A list read by key (a login, a slug): `after`, the previous page's last key, or `page`'s offset. */
export interface KeyPaging extends Paging {
  after: string;
  offset: number;
}

/** A paging parameter that isn't a positive integer. */
export class PagingError extends Error {
  override name = "PagingError";
}

/** `page` (≥ 1) and `per_page` (1..100, default `def`); a PagingError for anything else, as GitHub's 422. */
export function paging(url: URL, def = 30): Paging {
  const num = (k: string, d: number): number => {
    const v = url.searchParams.get(k);
    if (v === null || v === "") return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1)
      throw new PagingError(k + " must be a positive integer");
    return n;
  };
  return { page: num("page", 1), perPage: Math.min(num("per_page", def), 100) };
}

/** Paging for a keyed list: `after` if given, else `page`'s offset. */
export function keyPaging(url: URL, def = 30): KeyPaging {
  const p = paging(url, def);
  const after = url.searchParams.get("after") ?? "";
  return { ...p, after, offset: after === "" ? (p.page - 1) * p.perPage : 0 };
}

/**
 * The page from `rows`, read perPage + 1 past the cursor: the page, and the key the next page
 * starts after (undefined: this is the last).
 */
export function keyPage<T>(
  rows: readonly T[],
  p: KeyPaging,
  key: (row: T) => string,
): { page: T[]; next: string | undefined } {
  const page = rows.slice(0, p.perPage);
  const last = page.at(-1);
  return {
    page,
    next: rows.length > p.perPage && last !== undefined ? key(last) : undefined,
  };
}

/**
 * GitHub's `Link` header for a numbered page: `prev`, `next`, `last` (when `total` is known) and
 * `first`. `more` says whether a next page exists when the total isn't known. Undefined when
 * there's nothing to link.
 */
export function linkHeader(
  url: URL,
  origin: string,
  p: Paging,
  more: boolean,
  total?: number,
): string | undefined {
  const last =
    total === undefined ? undefined : Math.max(1, Math.ceil(total / p.perPage));
  const at = (n: number): string => {
    const u = new URL(url.pathname + url.search, origin);
    u.searchParams.set("per_page", String(p.perPage));
    u.searchParams.set("page", String(n));
    return "<" + u.href + ">";
  };
  const out: string[] = [];
  if (p.page > 1) out.push(at(p.page - 1) + '; rel="prev"');
  if (last !== undefined ? p.page < last : more)
    out.push(at(p.page + 1) + '; rel="next"');
  if (last !== undefined && p.page < last) out.push(at(last) + '; rel="last"');
  if (p.page > 1) out.push(at(1) + '; rel="first"');
  return out.length > 0 ? out.join(", ") : undefined;
}

/**
 * The `Link` header for a keyed page asked `after` a key: next continues after `next`, and first
 * starts over.
 */
export function keyLinkHeader(
  url: URL,
  origin: string,
  p: KeyPaging,
  next: string | undefined,
): string {
  const at = (after: string | undefined): string => {
    const u = new URL(url.pathname + url.search, origin);
    u.searchParams.set("per_page", String(p.perPage));
    u.searchParams.delete("page");
    if (after === undefined) u.searchParams.delete("after");
    else u.searchParams.set("after", after);
    return "<" + u.href + ">";
  };
  return [
    ...(next !== undefined ? [at(next) + '; rel="next"'] : []),
    at(undefined) + '; rel="first"',
  ].join(", ");
}

/** `per_page` for cursor lists (deliveries, the inbox): ≤ 100, `def` when missing or malformed. */
export function perPage(url: URL, def = 30): number {
  const n = Number(url.searchParams.get("per_page") ?? def);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 100) : def;
}

/** A cursor list's `Link: rel="next"` value, with `key=value` set on the request URL. */
export function linkNext(url: URL, key: string, value: string): string {
  const next = new URL(url);
  next.searchParams.set(key, value);
  return "<" + next.href + '>; rel="next"';
}
