// The reviews aspect's read (event-path.md, piece C): the Tenant's issues and pull requests as a
// reader may see them, newest update first. A page scans at most MAX_SCAN rows, and each row's
// repository is ranked for the reader by the one rule, as the directory's listing is.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Directory from "../directory/directory.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as ReviewsSql from "./reviews-sql.ts";
import * as Reviews from "./reviews.ts";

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

/** A stored pull's state, as this aspect wrote it (null for an issue, or one that doesn't parse). */
function pullOf(stored: string | null): Reviews.Pull | null {
  if (stored === null) return null;
  const v: unknown = JSON.parse(stored);
  return parsePull(v);
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A pull's state from JSON (the Repo's stream, or this aspect's column); null when it isn't one. */
function parsePull(v: unknown): Reviews.Pull | null {
  if (typeof v !== "object" || v === null) return null;
  const baseRef: unknown = Reflect.get(v, "baseRef");
  const draft: unknown = Reflect.get(v, "draft");
  const reviewState: unknown = Reflect.get(v, "reviewState");
  const mergeable: unknown = Reflect.get(v, "mergeable");
  const waitingOn: unknown = Reflect.get(v, "waitingOn");
  const additions: unknown = Reflect.get(v, "additions");
  const deletions: unknown = Reflect.get(v, "deletions");
  const changedFiles: unknown = Reflect.get(v, "changedFiles");
  if (typeof waitingOn !== "object" || waitingOn === null) return null;
  const waitKind: unknown = Reflect.get(waitingOn, "kind");
  const waitAccounts: unknown = Reflect.get(waitingOn, "accounts");
  if (
    typeof baseRef !== "string" ||
    typeof draft !== "boolean" ||
    !(
      reviewState === "none" ||
      reviewState === "commented" ||
      reviewState === "approved" ||
      reviewState === "changes_requested"
    ) ||
    !(
      mergeable === "clean" ||
      mergeable === "conflicting" ||
      mergeable === "unknown"
    ) ||
    !(
      waitKind === "author" ||
      waitKind === "reviewers" ||
      waitKind === "merger" ||
      waitKind === "nobody"
    ) ||
    !Array.isArray(waitAccounts) ||
    !isCount(additions) ||
    !isCount(deletions) ||
    !isCount(changedFiles)
  )
    return null;
  // An entry written before verdicts were carried has none.
  const verdicts: unknown = Reflect.get(v, "verdicts") ?? [];
  const verdictsMore: unknown = Reflect.get(v, "verdictsMore") ?? false;
  if (!Array.isArray(verdicts) || typeof verdictsMore !== "boolean")
    return null;
  return {
    baseRef,
    draft,
    reviewState,
    mergeable,
    waitingOn: {
      kind: waitKind,
      accounts: waitAccounts.filter((x): x is number => typeof x === "number"),
    },
    additions,
    deletions,
    changedFiles,
    verdicts: verdicts
      .slice(0, Reviews.MAX_VERDICTS)
      .map(verdictOf)
      .filter((x): x is Reviews.Verdict => x !== null),
    verdictsMore,
  };
}

/** A verdict from JSON; null when it isn't one. */
function verdictOf(v: unknown): Reviews.Verdict | null {
  if (typeof v !== "object" || v === null) return null;
  const accountId: unknown = Reflect.get(v, "accountId");
  const state: unknown = Reflect.get(v, "state");
  const current: unknown = Reflect.get(v, "current");
  return typeof accountId === "number" &&
    Number.isSafeInteger(accountId) &&
    (state === "approved" ||
      state === "changes_requested" ||
      state === "dismissed") &&
    typeof current === "boolean"
    ? { accountId, state, current }
    : null;
}

/** A pull as `self` lists it: their own verdict, not everyone's. */
function listedPull(
  pull: Reviews.Pull | null,
  self: number | null,
): Reviews.ListedPull | null {
  if (pull === null) return null;
  const { verdicts, ...rest } = pull;
  const mine =
    self === null ? undefined : verdicts.find((v) => v.accountId === self);
  return {
    ...rest,
    myVerdict:
      mine === undefined ? null : { state: mine.state, current: mine.current },
  };
}

function entryOf(
  reader: Directory.Reader,
  r: ReviewsSql.ReviewRow,
): Reviews.Listed {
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
    comments: r.comments,
    pull: listedPull(
      pullOf(r.pull),
      reader.kind === "account" ? (reader.accounts[0] ?? null) : null,
    ),
    role: reader.kind === "account" ? ReachSql.roleAt(r.rank) : null,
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
  const match = q.q === null ? null : ReviewsSql.matchOf(q.q);
  const out: Reviews.Listed[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const rows = ReviewsSql.reviewsPage(context.sql, {
      state: q.state,
      repoId: q.repoId,
      kind: q.kind,
      authorId: q.filter === "authored" ? self : null,
      involvedId: q.filter === "involved" ? self : null,
      match,
      after,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      after = { updatedAt: r.updatedAt, repoId: r.repoId, number: r.number };
      if (DirectoryOps.readerSees(r, granted)) out.push(entryOf(reader, r));
      if (out.length === q.limit) break;
    }
    if (rows.length < STEP && out.length < q.limit)
      return { reviews: out, cursor: null };
  }
  return { reviews: out, cursor: after === null ? null : cursorOf(after) };
}

export { list, parsePull };
