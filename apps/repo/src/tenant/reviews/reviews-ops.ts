// The reviews aspect's read (event-path.md, piece C): the Tenant's issues and pull requests as a
// reader may see them, newest update first. A page scans at most MAX_SCAN rows, and each row's
// repository is ranked for the reader by the one rule, as the directory's listing is.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as ReviewsSql from "./reviews-sql.ts";
import * as Reviews from "./reviews.ts";

const MAX_SCAN = 2000;
const STEP = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** The waiting order's cursors start with this; the update order's are the bare keyset. */
const WAITING = "waiting.";

/**
 * A cursor: `<updatedAt>.<repoId>.<number>` of the last row scanned, or in the waiting order
 * `waiting.<waitingSince>.<repoId>.<number>`; one from the other order is refused.
 */
function keysetOf(
  cursor: string,
  order: ReviewsSql.ReviewOrder,
): ReviewsSql.ReviewKeyset {
  const waiting = cursor.startsWith(WAITING);
  if (waiting !== (order === "waiting"))
    return contract("cursor is not one this list gave");
  const [k, r, n] = (waiting ? cursor.slice(WAITING.length) : cursor)
    .split(".")
    .map(Number);
  if (
    k === undefined ||
    r === undefined ||
    n === undefined ||
    ![k, r, n].every(Number.isSafeInteger)
  )
    return contract("cursor is not one this list gave");
  return { key: k, repoId: r, number: n };
}

const cursorOf = (
  k: ReviewsSql.ReviewKeyset,
  order: ReviewsSql.ReviewOrder,
): string =>
  (order === "waiting" ? WAITING : "") +
  String(k.key) +
  "." +
  String(k.repoId) +
  "." +
  String(k.number);

/** A stored pull's state, as this aspect wrote it (null for an issue, or one that doesn't parse). */
function pullOf(stored: string | null): Reviews.Pull | null {
  if (stored === null) return null;
  const v: unknown = JSON.parse(stored);
  return parsePull(v);
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A count, or null: not known yet. */
const isCountOrNull = (v: unknown): v is number | null =>
  v === null || isCount(v);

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
    !isCountOrNull(additions) ||
    !isCountOrNull(deletions) ||
    !isCountOrNull(changedFiles)
  )
    return null;
  // An entry from before verdicts were carried has none, at revision 0.
  const revision: unknown = Reflect.get(v, "revision") ?? 0;
  const verdicts: unknown = Reflect.get(v, "verdicts") ?? [];
  // And one from before failing required checks were carried names none.
  const failing: unknown = Reflect.get(v, "failingRequired") ?? [];
  // And one from before their URLs were carried links none.
  const urls: unknown = Reflect.get(v, "failingUrls") ?? [];
  const checks: unknown = Reflect.get(v, "checks");
  if (
    !isCount(revision) ||
    !Array.isArray(verdicts) ||
    !Array.isArray(failing) ||
    !Array.isArray(urls)
  )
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
    revision,
    verdicts: verdicts
      .slice(0, Reviews.MAX_VERDICTS)
      .map(verdictOf)
      .filter((x): x is Reviews.Verdict => x !== null),
    failingRequired: failing
      .filter((x): x is string => typeof x === "string")
      .slice(0, Reviews.MAX_FAILING_REQUIRED),
    failingUrls: urls
      .slice(0, Reviews.MAX_FAILING_REQUIRED)
      .map((x) =>
        typeof x === "string" && x.length <= Reviews.MAX_FAILING_URL ? x : null,
      ),
    checks:
      checks === "failing" || checks === "pending" || checks === "passing"
        ? checks
        : null,
  };
}

/** A verdict from JSON; null when it isn't one. */
function verdictOf(v: unknown): Reviews.Verdict | null {
  if (typeof v !== "object" || v === null) return null;
  const accountId: unknown = Reflect.get(v, "accountId");
  const state: unknown = Reflect.get(v, "state");
  const revision: unknown = Reflect.get(v, "revision");
  return typeof accountId === "number" &&
    Number.isSafeInteger(accountId) &&
    (state === "approved" ||
      state === "changes_requested" ||
      state === "dismissed") &&
    isCount(revision)
    ? { accountId, state, revision }
    : null;
}

/** A pull as its reader lists it: their own verdict (the row's, joined from review_verdicts). */
function listedPull(
  pull: Reviews.Pull | null,
  r: ReviewsSql.ReviewRow,
): Reviews.ListedPull | null {
  if (pull === null) return null;
  const { verdicts: _carried, ...rest } = pull;
  return {
    ...rest,
    myVerdict:
      r.myState === null || r.myRevision === null
        ? null
        : { state: r.myState, current: r.myRevision === pull.revision },
  };
}

/** A row's labels (json_group_array's), each a name and a color. */
function labelsOf(stored: string): Reviews.ListedLabel[] {
  const v: unknown = JSON.parse(stored);
  if (!Array.isArray(v)) return [];
  const out: Reviews.ListedLabel[] = [];
  for (const l of v) {
    if (typeof l !== "object" || l === null) continue;
    const name: unknown = Reflect.get(l, "name");
    const color: unknown = Reflect.get(l, "color");
    if (typeof name === "string" && typeof color === "string")
      out.push({ name, color });
  }
  return out;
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
    labels: labelsOf(r.labels),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    closedAt: r.closedAt,
    mergedAt: r.mergedAt,
    comments: r.comments,
    pull: listedPull(pullOf(r.pull), r),
    queue:
      r.queuePosition === null || r.queueState === null || r.queuedAt === null
        ? null
        : {
            position: r.queuePosition,
            state: r.queueState,
            enqueuedAt: r.queuedAt,
          },
    role: reader.kind === "account" ? ReachSql.roleAt(r.rank) : null,
    waitingSince: r.kind === "pull" ? r.waitingSince : null,
  };
}

/**
 * `GET /reviews`: `involved` (asked to review, or assigned) and `authored` are the reader's own;
 * a signed-out reader has neither. A token or grant without `issues` or `pull_requests` gets those
 * entries only where a visitor does, and `withheld` says so. The cursor resumes below the last row scanned; null when done.
 */
function list(
  context: Tenant.Context,
  asked: Directory.Reader,
  q: Reviews.Query,
  now: number,
): Reviews.ReviewsAnswer {
  // One public repository's, which the reader's token or grant leaves out: a visitor's page.
  const reader = DirectoryOps.readerOn(context, asked, q.repoId, now);
  const order = q.sort ?? "updated";
  const waiting = order === "waiting";
  const self = reader.kind === "account" ? (reader.accounts[0] ?? null) : null;
  if (q.filter !== "all" && self === null)
    return {
      reviews: [],
      cursor: null,
      ...(q.narrow?.count === true ? { total: totalOf(0) } : {}),
    };
  const kinds: readonly Reviews.Entry["kind"][] = waiting
    ? ["pull"]
    : q.kind === null
      ? ["issue", "pull"]
      : [q.kind];
  const lacks = EventPermissions.missing(reader);
  const closed = kinds.filter((k) =>
    lacks.has(EventPermissions.neededForEntry(k)),
  );
  const withheld =
    closed.length === 0 ||
    (q.repoId !== null &&
      DirectorySql.selectRepo(context.sql, q.repoId)?.visibility === "public")
      ? {}
      : { withheld: closed.map(EventPermissions.neededForEntry) };
  const rank = DirectoryOps.readerRank(reader);
  const granted = DirectoryOps.readerGrants(reader, now);
  let after = q.cursor === null ? null : keysetOf(q.cursor, order);
  const narrow = q.narrow ?? {};
  const match =
    q.q === null ? null : ReviewsSql.matchOf(q.q, narrow.prefix === true);
  // Waiting is a pull request's, and only while it's open.
  const filters: ReviewsSql.ReviewFilters = {
    state: waiting ? "open" : q.state,
    repoId: q.repoId,
    kind: waiting ? "pull" : q.kind,
    authorId: q.filter === "authored" ? self : null,
    involvedId: q.filter === "involved" ? self : null,
    match,
    narrow,
    closed,
  };
  // Counted on a first page only: a later page's reader already has it.
  const total =
    narrow.count === true && q.cursor === null
      ? totalOf(
          ReviewsSql.reviewsCount(context.sql, {
            ...filters,
            rank,
            granted,
            cap: Reviews.MAX_COUNT,
          }),
        )
      : undefined;
  const out: Reviews.Listed[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const rows = ReviewsSql.reviewsPage(context.sql, {
      ...filters,
      self,
      after,
      order,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      after = {
        key: waiting ? r.waitingSince : r.updatedAt,
        repoId: r.repoId,
        number: r.number,
      };
      if (DirectoryOps.readerSees(r, granted)) out.push(entryOf(reader, r));
      if (out.length === q.limit) break;
    }
    if (rows.length < STEP && out.length < q.limit)
      return {
        reviews: out,
        cursor: null,
        ...(total === undefined ? {} : { total }),
        ...withheld,
      };
  }
  return {
    reviews: out,
    cursor: after === null ? null : cursorOf(after, order),
    ...(total === undefined ? {} : { total }),
    ...withheld,
  };
}

/** A count as the answer's total: past MAX_COUNT, capped there. */
const totalOf = (n: number): Reviews.Total =>
  n > Reviews.MAX_COUNT
    ? { count: Reviews.MAX_COUNT, capped: true }
    : { count: n, capped: false };

export { list, parsePull };
