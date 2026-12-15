// Pages as rest answers them: the items, an opaque cursor for the next page, and the total when
// it's known. api turns `next` into its Link header; rest knows nothing of URLs or headers.
//
// A cursor wraps the source's own key (a directory name, a Tenant's id, the merged reads' cursor)
// with a kind, so a cursor from one list is refused by another rather than misread.

import { HttpError } from "@githost/lib/http-error";

export interface Page<T> {
  readonly items: readonly T[];
  /** The cursor of the next page; null on the last. */
  readonly next: string | null;
  readonly total?: number | undefined;
  /**
   * What the caller's token or grant kept out of the list: permissions by GitHub's names, and
   * "account" for what's in no repository. Absent when nothing is.
   */
  readonly withheld?: readonly string[] | undefined;
}

/** A page request, as api parses it from `?cursor=&per_page=`. */
export interface PageQuery {
  readonly cursor?: string | undefined;
  /** 1–MAX_LIMIT; DEFAULT_LIMIT when absent. */
  readonly limit?: number | undefined;
}

/** GitHub's default and largest `per_page`. */
export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 100;

/**
 * What a cursor wraps: a name key, an id key, or another service's own cursor (repo's merged
 * reads, and each of the Inbox's lists, whose cursors differ in form), and the deleted list's
 * keyset (a deletion's time and id).
 */
export type CursorKind =
  | "name"
  | "id"
  | "reads"
  | "pulls"
  | "threads"
  | "mutes"
  | "watches"
  | "invitations"
  | "people"
  | "forks"
  | "deleted"
  | "ci";

const PREFIX: Readonly<Record<CursorKind, string>> = {
  name: "n",
  id: "i",
  reads: "r",
  pulls: "p",
  threads: "t",
  mutes: "m",
  watches: "w",
  invitations: "v",
  people: "l",
  forks: "f",
  deleted: "d",
  ci: "c",
};

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** The page size asked, or the default; out of range is refused, never cut. */
export function limitOf(q: PageQuery): number {
  const n = q.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT)
    throw invalid("limit must be 1 to " + String(MAX_LIMIT));
  return n;
}

const b64u = (s: string): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function unb64u(s: string): string | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

/** The cursor that resumes after `key`. */
export function cursorOf(kind: CursorKind, key: string | number): string {
  return b64u(PREFIX[kind] + "." + String(key));
}

/** The key a query's cursor resumes after; undefined on the first page. 422 for a cursor not of `kind`. */
export function keyOf(q: PageQuery, kind: CursorKind): string | undefined {
  if (q.cursor === undefined) return undefined;
  const text = unb64u(q.cursor);
  const head = PREFIX[kind] + ".";
  if (text === undefined || !text.startsWith(head))
    throw invalid("cursor isn't one this list gave");
  return text.slice(head.length);
}

/** An id cursor's key; 0 (before every id) on the first page. */
export function idKeyOf(q: PageQuery): number {
  const key = keyOf(q, "id");
  if (key === undefined) return 0;
  const n = Number(key);
  if (!Number.isSafeInteger(n) || n < 0)
    throw invalid("cursor isn't one this list gave");
  return n;
}

/** An empty last page. */
export const emptyPage = <T>(): Page<T> => ({ items: [], next: null });
