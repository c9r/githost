// A repository search's narrowing and order, shared by the Tenant that answers it and the merged
// reads that merge its sources.
//
// The narrowing has one wire form for every hop (web's read, the merged reads' sources, the
// Tenant's pull and its directory search): query parameters, written by searchParams and read back
// by searchNarrowOf.
//
// The order: relevance scores from different Tenants don't compare, so a search ranks by what does.
// Each match falls in a tier by how its name meets the words (the exact name, then a name that starts
// with them, then one that holds them, then a match in the description only), and within a tier the
// most recently pushed comes first, then the lower id. Every source computes the same key from the
// same row, so the merge interleaves them exactly. A relevance index across Tenants is a later
// piece.

import { HttpError } from "@githost/lib/http-error";
import type * as Directory from "./directory.ts";

/** The parameters searchParams writes. */
const SEARCH_NARROW_KEYS = ["in", "owner", "pushed", "count"] as const;

/** The longest login an owner narrowing takes. */
const MAX_OWNER = 100;

/** A narrowing as query parameters (null leaves one out), for a client's query string. */
function searchParams(
  n: Directory.SearchNarrow,
): Record<(typeof SEARCH_NARROW_KEYS)[number], string | null> {
  return {
    in: n.in ?? null,
    owner: n.owner ?? null,
    pushed:
      n.pushed === undefined
        ? null
        : String(n.pushed.min ?? "") + ".." + String(n.pushed.max ?? ""),
    count: n.count === true ? "1" : null,
  };
}

/** A narrowing as one string of query parameters (empty for none), for a wire that carries it whole. */
function searchText(n: Directory.SearchNarrow): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(searchParams(n)))
    if (v !== null) out.set(k, v);
  return out.toString();
}

/** The narrowing `params` hold; 400 contract for a value that isn't one. */
function searchNarrowOf(params: URLSearchParams): Directory.SearchNarrow {
  const where = params.get("in");
  if (!(where === null || where === "name" || where === "description"))
    contract("in must be name or description");
  const owner = params.get("owner");
  if (owner !== null && (owner === "" || owner.length > MAX_OWNER))
    contract("owner must be a login");
  const pushed = rangeOf(params.get("pushed"));
  const count = params.get("count");
  if (!(count === null || count === "1")) contract("count must be 1");
  return {
    ...(where === "name" || where === "description" ? { in: where } : {}),
    ...(owner === null ? {} : { owner }),
    ...(pushed === undefined ? {} : { pushed }),
    ...(count === null ? {} : { count: true }),
  };
}

function rangeOf(v: string | null): Directory.SearchRange | undefined {
  if (v === null) return undefined;
  const m = /^(\d{0,16})\.\.(\d{0,16})$/.exec(v);
  if (m === null) return contract("pushed must be min..max");
  const side = (s: string | undefined): number | null =>
    s === undefined || s === "" ? null : Number(s);
  const min = side(m[1]);
  const max = side(m[2]);
  if (min === null && max === null) return contract("pushed needs a side");
  if (min !== null && max !== null && min > max)
    return contract("pushed must have min ≤ max");
  return { min, max };
}

/** A search's words, lowercased: each must match, in any order. */
function searchWords(q: string): string[] {
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
}

/**
 * A match's tier for the words `q` (as one phrase, single-spaced): 0 the exact name, 1 a name
 * starting with them, 2 one holding them, 3 neither (the words are elsewhere).
 */
function searchTier(q: string, name: string): number {
  const ql = searchWords(q).join(" ");
  const n = name.toLowerCase();
  return n === ql ? 0 : n.startsWith(ql) ? 1 : n.includes(ql) ? 2 : 3;
}

/** A search's position in one source: the last match's tier, push time (0 for never) and id. */
interface SearchKey {
  readonly tier: number;
  readonly pushedAt: number;
  readonly repoId: number;
}

/** A source's cursor after `r`: `<tier>.<pushedAt>.<repoId>`. */
function searchCursor(q: string, r: Directory.RepoEntry): string {
  return (
    String(searchTier(q, r.name)) +
    "." +
    String(r.pushedAt ?? 0) +
    "." +
    String(r.repoId)
  );
}

/** The position a source's cursor names; undefined for one this search didn't give. */
function searchKeyOf(cursor: string): SearchKey | undefined {
  const m = /^([0-3])\.(\d{1,16})\.(\d{1,16})$/.exec(cursor);
  if (m === null) return undefined;
  const k = {
    tier: Number(m[1]),
    pushedAt: Number(m[2]),
    repoId: Number(m[3]),
  };
  return Number.isSafeInteger(k.pushedAt) && Number.isSafeInteger(k.repoId)
    ? k
    : undefined;
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

export {
  SEARCH_NARROW_KEYS,
  searchParams,
  searchText,
  searchNarrowOf,
  searchWords,
  searchTier,
  searchCursor,
  searchKeyOf,
};
export type { SearchKey };
