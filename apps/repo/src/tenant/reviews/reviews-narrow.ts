// What an issue and pull request search narrows a reviews read to beyond the list's own filters:
// those of main's search qualifiers the Tenant's reviews table answers exactly (author:, assignee:
// and no:assignee, review-requested:, mentions:, commenter:, involves:, is:merged and is:unmerged,
// draft:, comments: and updated:), and whether to count the matches. One wire form
// for every hop (web's read, the merged reads' sources, the Tenant's pull): query parameters,
// written by narrowParams and read back by narrowOf.

import { HttpError } from "@githost/lib/http-error";
import type * as Reviews from "./reviews.ts";

/** The parameters narrowParams writes, in the order it writes them. */
const NARROW_KEYS = [
  "authorId",
  "involvedId",
  "noAssignee",
  "requestedId",
  "mentionedId",
  "commenterId",
  "involvesId",
  "merged",
  "draft",
  "comments",
  "updated",
  "count",
] as const;

/** A narrowing as query parameters (null leaves one out), for a client's query string. */
function narrowParams(
  n: Reviews.Narrow,
): Record<(typeof NARROW_KEYS)[number], string | number | null> {
  return {
    authorId: n.authorId ?? null,
    involvedId: n.involvedId ?? null,
    noAssignee: n.noAssignee === true ? "true" : null,
    requestedId: n.requestedId ?? null,
    mentionedId: n.mentionedId ?? null,
    commenterId: n.commenterId ?? null,
    involvesId: n.involvesId ?? null,
    merged: n.merged === undefined ? null : String(n.merged),
    draft: n.draft === undefined ? null : String(n.draft),
    comments: n.comments === undefined ? null : rangeText(n.comments),
    updated: n.updated === undefined ? null : rangeText(n.updated),
    count: n.count === true ? "1" : null,
  };
}

/** A narrowing as one string of query parameters (empty for none), for a wire that carries it whole. */
function narrowText(n: Reviews.Narrow): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(narrowParams(n)))
    if (v !== null) out.set(k, String(v));
  return out.toString();
}

/** The narrowing `params` hold; 400 contract for a value that isn't one. */
function narrowOf(params: URLSearchParams): Reviews.Narrow {
  const authorId = idOf(params, "authorId");
  const involvedId = idOf(params, "involvedId");
  const noAssignee = boolOf(params, "noAssignee");
  const requestedId = idOf(params, "requestedId");
  const mentionedId = idOf(params, "mentionedId");
  const commenterId = idOf(params, "commenterId");
  const involvesId = idOf(params, "involvesId");
  const merged = boolOf(params, "merged");
  const draft = boolOf(params, "draft");
  const comments = rangeOf(params, "comments");
  const updated = rangeOf(params, "updated");
  const count = params.get("count");
  if (!(count === null || count === "1")) contract("count must be 1");
  return {
    ...(authorId === undefined ? {} : { authorId }),
    ...(involvedId === undefined ? {} : { involvedId }),
    ...(noAssignee === true ? { noAssignee } : {}),
    ...(requestedId === undefined ? {} : { requestedId }),
    ...(mentionedId === undefined ? {} : { mentionedId }),
    ...(commenterId === undefined ? {} : { commenterId }),
    ...(involvesId === undefined ? {} : { involvesId }),
    ...(merged === undefined ? {} : { merged }),
    ...(draft === undefined ? {} : { draft }),
    ...(comments === undefined ? {} : { comments }),
    ...(updated === undefined ? {} : { updated }),
    ...(count === null ? {} : { count: true }),
  };
}

/** Whether a narrowing narrows anything (counting aside). */
function narrows(n: Reviews.Narrow): boolean {
  return (
    n.authorId !== undefined ||
    n.involvedId !== undefined ||
    n.noAssignee === true ||
    n.requestedId !== undefined ||
    n.mentionedId !== undefined ||
    n.commenterId !== undefined ||
    n.involvesId !== undefined ||
    n.merged !== undefined ||
    n.draft !== undefined ||
    n.comments !== undefined ||
    n.updated !== undefined
  );
}

const rangeText = (r: Reviews.Range): string =>
  (r.min === null ? "" : String(r.min)) +
  ".." +
  (r.max === null ? "" : String(r.max));

function idOf(params: URLSearchParams, key: string): number | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  const n = Number(v);
  return /^[1-9]\d*$/.test(v) && Number.isSafeInteger(n)
    ? n
    : contract(key + " must be an id");
}

function boolOf(params: URLSearchParams, key: string): boolean | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  if (v === "true") return true;
  if (v === "false") return false;
  return contract(key + " must be true or false");
}

/** `min..max`, either side empty for open; both whole numbers at least 0, min ≤ max. */
function rangeOf(
  params: URLSearchParams,
  key: string,
): Reviews.Range | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  const m = /^(\d{0,16})\.\.(\d{0,16})$/.exec(v);
  if (m === null) return contract(key + " must be min..max");
  const side = (s: string | undefined): number | null =>
    s === undefined || s === "" ? null : Number(s);
  const min = side(m[1]);
  const max = side(m[2]);
  if (min === null && max === null) return contract(key + " needs a side");
  if (min !== null && max !== null && min > max)
    return contract(key + " must have min ≤ max");
  return { min, max };
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

export { NARROW_KEYS, narrowOf, narrowParams, narrowText, narrows };
