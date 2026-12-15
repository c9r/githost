// The reviews aspect's read (event-path.md, piece C): the Tenant's issues and pull requests as a
// reader may see them, newest update first. A page scans at most MAX_SCAN rows, and each row's
// repository is ranked for the reader by the one rule, as the directory's listing is.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Directory from "../directory/directory.ts";
import type * as Tenant from "../tenant.ts";
import * as ReviewsSql from "./reviews-sql.ts";
import type * as Reviews from "./reviews.ts";

const MAX_SCAN = 2000;
const STEP = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A cursor: `<updatedAt>.<repoId>.<number>` of the last row scanned. */
function keysetOf(cursor: string): ReviewsSql.ReviewKeyset {
  const [u, r, n] = cursor.split(".").map(Number);
  if (
    u === undefined ||
    r === undefined ||
    n === undefined ||
    ![u, r, n].every(Number.isSafeInteger)
  )
    return contract("cursor is not one this list gave");
  return { updatedAt: u, repoId: r, number: n };
}

const cursorOf = (k: ReviewsSql.ReviewKeyset): string =>
  String(k.updatedAt) + "." + String(k.repoId) + "." + String(k.number);

function entryOf(r: ReviewsSql.ReviewRow): Reviews.Entry {
  const involved: unknown = JSON.parse(r.involved);
  return {
    repoId: r.repoId,
    number: r.number,
    kind: r.kind,
    state: r.state,
    title: r.title,
    authorId: r.authorId,
    involved: Array.isArray(involved)
      ? involved.filter((x): x is number => typeof x === "number")
      : [],
    updatedAt: r.updatedAt,
  };
}

/**
 * `GET /reviews`: `involved` (asked to review, or assigned) and `authored` are the reader's own;
 * a signed-out reader has neither. The cursor resumes below the last row scanned; null when done.
 */
function list(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Reviews.Query,
  now: number,
): Reviews.ReviewsAnswer {
  const self = reader.kind === "account" ? (reader.accounts[0] ?? null) : null;
  if (q.filter !== "all" && self === null) return { reviews: [], cursor: null };
  const rank = DirectoryOps.readerRank(reader);
  const granted = DirectoryOps.readerGrants(reader, now);
  let after = q.cursor === null ? null : keysetOf(q.cursor);
  const out: Reviews.Entry[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const rows = ReviewsSql.reviewsPage(context.sql, {
      state: q.state,
      repoId: q.repoId,
      authorId: q.filter === "authored" ? self : null,
      involvedId: q.filter === "involved" ? self : null,
      after,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      after = { updatedAt: r.updatedAt, repoId: r.repoId, number: r.number };
      if (DirectoryOps.readerSees(r, granted)) out.push(entryOf(r));
      if (out.length === q.limit) break;
    }
    if (rows.length < STEP && out.length < q.limit)
      return { reviews: out, cursor: null };
  }
  return { reviews: out, cursor: after === null ? null : cursorOf(after) };
}

export { list };
