// The directory aspect's ops: the Tenant's repositories as a principal reaches them (by the one
// rule, a public repository counting as read), or all of them for Account and Repo; and the
// accounts it holds, for display.
import { HttpError } from "@githost/lib/http-error";
import { pastCounting } from "@githost/lib/page-skip";
import * as MadeOps from "../reach/made-ops.ts";
import * as ReachOps from "../reach/reach-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantSql from "../tenant-sql.ts";
import * as ViewsOps from "../views/views-ops.ts";
import type * as Tenant from "../tenant.ts";
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import { missing } from "../../events/event-permissions.ts";
import * as DirectoryCursor from "./directory-cursor.ts";
import type * as Audit from "@githost/lib/audit";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "./directory-sql.ts";
import type * as Directory from "./directory.ts";
import { MAX_LIST_REPOS, MAX_SEARCH_COUNT } from "./directory.ts";
import * as DirectoryNarrow from "./directory-narrow.ts";

/** Most rows one listing scans to fill a page for a principal: a bounded read, never one that grows. */
const MAX_SCAN = 2000;

/** The reader's rank as SQL per `repos` row: every repository for `all`, public ones signed out. */
function rankSql(reader: Directory.Reader): ReachSql.RankSql {
  switch (reader.kind) {
    case "all":
      return { sql: "1", args: [] };
    case "public":
      return ReachSql.PUBLIC_RANK;
    case "account":
      return ReachSql.lowestRank(reader.accounts, {
        public: true,
        direct: true,
      });
  }
}

/**
 * The repositories an agent's grant and the token leave the reader: null for any, else the ids
 * both allow (an expired grant leaves none: expired reads as no reach, never as no limit).
 */
function grantedIds(
  reader: Directory.Reader,
  now: number,
): readonly number[] | null {
  if (reader.kind !== "account") return null;
  const grant = reader.grant;
  if (grant !== null && grant.expiresAt !== null && grant.expiresAt <= now)
    return [];
  const byGrant = grant === null || grant.repos === "all" ? null : grant.repos;
  const byToken = reader.tokenRepos;
  if (byGrant === null) return byToken;
  if (byToken === null) return byGrant;
  return byGrant.filter((id) => byToken.includes(id));
}

/**
 * Whether the reader also sees the public repositories its token and grant leave out, as a visitor
 * does: on a read a visitor could make too, which names an owner, a repository or names (an owner's
 * list, one repository's reviews), never on the reader's own merged lists, which are what it was
 * given. Not under an expired grant, which reaches nothing.
 */
function seesPublic(reader: Directory.Reader, now: number): boolean {
  const expires =
    reader.kind === "account" ? (reader.grant?.expiresAt ?? null) : null;
  return expires === null || expires > now;
}

/**
 * The reader of one named repository's rows: a visitor (public) where the repository is public and
 * the reader's token or grant leaves it out, else the reader itself. At most one row read.
 */
function readerOn(
  context: Tenant.Context,
  reader: Directory.Reader,
  repoId: number | null,
  now: number,
): Directory.Reader {
  const granted = grantedIds(reader, now);
  if (repoId === null || granted === null || granted.includes(repoId))
    return reader;
  return seesPublic(reader, now) &&
    DirectorySql.selectRepo(context.sql, repoId)?.visibility === "public"
    ? { kind: "public" }
    : reader;
}

function entry(
  reader: Directory.Reader,
  r: DirectorySql.ListedRow,
): Directory.RepoEntry {
  return {
    repoId: r.repoId,
    name: r.name,
    ownerId: r.ownerId,
    ownerLogin: r.ownerLogin,
    visibility: r.visibility,
    createdAt: r.createdAt,
    description: r.description,
    defaultBranch: r.defaultBranch,
    parentId: r.parentId,
    updatedAt: r.updatedAt,
    pushedAt: r.pushedAt === 0 ? null : r.pushedAt,
    lastPush:
      r.lastPushRef === null
        ? null
        : { accountId: r.lastPushId, ref: r.lastPushRef },
    refs: r.refs,
    openPulls: r.openPulls,
    role: reader.kind === "account" ? ReachSql.roleAt(r.rank) : null,
  };
}

/** A listed repository as the reader's entry: a visitor's (no role) where its token or grant leaves it out. */
function entryWithin(
  reader: Directory.Reader,
  r: DirectorySql.ListedRow,
  granted: readonly number[] | null,
): Directory.RepoEntry {
  return entry(
    granted === null || granted.includes(r.repoId)
      ? reader
      : { kind: "public" },
    r,
  );
}

/** `visible`, or a public repository where `open` (seesPublic). */
/** Whether a row passes the list's own filters: its privacy and whether it's a fork. */
function kept(q: Directory.ListReposQuery, r: DirectorySql.ListedRow): boolean {
  if (q.privacy === "public" && r.visibility !== "public") return false;
  if (q.privacy === "private" && r.visibility === "public") return false;
  if (q.fork !== undefined && (r.parentId !== null) !== q.fork) return false;
  return true;
}

function listable(
  r: DirectorySql.ListedRow,
  granted: readonly number[] | null,
  open: boolean,
): boolean {
  return visible(r, granted) || (open && r.visibility === "public");
}

/** Whether a row on a repository is the reader's: reached by every link, and within an agent's grant. */
function visible(
  r: { readonly rank: number; readonly repoId: number },
  granted: readonly number[] | null,
): boolean {
  return r.rank > 0 && (granted === null || granted.includes(r.repoId));
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A list's cursor: its sort and direction, then the last row's id and key, so it's only good for the same list. */
function cursorOf(
  sort: Directory.RepoSort,
  direction: Directory.Direction,
  r: DirectorySql.ListedRow,
): string {
  const key = sort === "name" ? r.nameLc : String(timeKey(sort, r));
  return sort + "." + direction + "." + String(r.repoId) + "." + key;
}

function keysetOf(
  sort: Directory.RepoSort,
  direction: Directory.Direction,
  cursor: string,
): DirectorySql.RepoKeyset {
  const [s, d, id, ...rest] = cursor.split(".");
  const key = rest.join(".");
  const repoId = Number(id);
  if (s !== sort || d !== direction || !Number.isSafeInteger(repoId))
    return contract("The cursor is for another list");
  if (sort === "name") return { key, repoId };
  const at = Number(key);
  return Number.isSafeInteger(at)
    ? { key: at, repoId }
    : contract("Bad cursor");
}

/** GitHub's defaults: by name ascending, newest first. */
const DEFAULT_DIRECTION: Readonly<
  Record<Directory.RepoSort, Directory.Direction>
> = { name: "asc", created: "desc", updated: "desc", pushed: "desc" };

/** A time sort's key on a row. */
function timeKey(
  sort: Exclude<Directory.RepoSort, "name">,
  r: DirectorySql.ListedRow,
): number {
  switch (sort) {
    case "created":
      return r.createdAt;
    case "updated":
      return r.updatedAt;
    case "pushed":
      return r.pushedAt;
  }
}

/** What a list's sealed cursor is bound to (directory-cursor.ts): this Tenant's list, for this reader. */
function bindingOf(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Directory.ListReposQuery,
  direction: Directory.Direction,
): DirectoryCursor.CursorBinding {
  return {
    tenantId: context.entity.tenantId,
    ownerId: q.ownerId,
    sort: q.sort,
    direction,
    reader: reader.kind === "account" ? (reader.accounts[0] ?? 0) : reader.kind,
  };
}

/**
 * `GET /directory/repos`: the reader's repositories in the list's order (only those `privacy` and
 * `fork` keep, when given), a page of at most `limit`, scanning at most MAX_SCAN rows; `next` resumes after the last row scanned, sealed when that row
 * is one the reader can't see (directory-cursor.ts).
 */
async function listRepos(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Directory.ListReposQuery,
  now: number,
): Promise<Directory.ListReposAnswer> {
  const count =
    q.ownerId === null ? null : repoCount(context, reader, q.ownerId);
  const direction = q.direction ?? DEFAULT_DIRECTION[q.sort];
  const binding = bindingOf(context, reader, q, direction);
  const keys = context.env.DATA_KEYS;
  const granted = grantedIds(reader, now);
  // An owner's list is one a visitor opens; without an owner it's the reader's own.
  const open = q.ownerId !== null && seesPublic(reader, now);
  const rank = rankSql(reader);
  const repos: Directory.RepoEntry[] = [];
  let after =
    q.cursor === null
      ? null
      : keysetOf(
          q.sort,
          direction,
          await DirectoryCursor.openCursor(keys, binding, q.cursor),
        );
  let last: DirectorySql.ListedRow | undefined;
  let scanned = 0;
  const skip = q.skip ?? 0;
  let passed = 0;
  while (repos.length < q.limit && scanned < MAX_SCAN) {
    const rows = DirectorySql.repoPage(context.sql, {
      ownerId: q.ownerId,
      sort: q.sort,
      direction,
      after,
      repoIds: granted,
      orPublic: open,
      rank,
      limit: MAX_LIST_REPOS,
    });
    for (const r of rows) {
      last = r;
      scanned++;
      if (listable(r, granted, open) && kept(q, r)) {
        if (passed < skip) passed++;
        else repos.push(entryWithin(reader, r, granted));
      }
      if (repos.length === q.limit) break;
    }
    if (last === undefined) return { repos, next: null, count };
    if (rows.length < MAX_LIST_REPOS && repos.length < q.limit)
      return { repos, next: null, count };
    after = {
      key: q.sort === "name" ? last.nameLc : timeKey(q.sort, last),
      repoId: last.repoId,
    };
  }
  if (last === undefined) return { repos, next: null, count };
  if (skip > 0 && repos.length < q.limit) throw pastCounting();
  const next = cursorOf(q.sort, direction, last);
  return {
    repos,
    next:
      listable(last, granted, open) && kept(q, last)
        ? next
        : await DirectoryCursor.sealCursor(keys, binding, next),
    count,
  };
}

/**
 * Whether `accountId` sees every repository here: the Tenant's own account, an org owner, a member
 * under a base role, or an agent of the Tenant's person.
 */
function seesAll(context: Tenant.Context, accountId: number): boolean {
  const tenantId = context.entity.tenantId;
  if (accountId === tenantId) return true;
  const member = ReachSql.selectMember(context.sql, accountId);
  if (member !== undefined)
    return member.role === "owner" || ReachSql.selectBase(context.sql) !== null;
  const account = DirectorySql.selectAccount(context.sql, accountId);
  return (
    context.entity.kind === "User" &&
    account?.kind === "Bot" &&
    account.ownerId === tenantId
  );
}

/**
 * An owner's repository count as the reader may count it (Directory.RepoCount): two row reads and at
 * most two per link of the reader's chain, however many repositories the owner has.
 */
function repoCount(
  context: Tenant.Context,
  reader: Directory.Reader,
  ownerId: number,
): Directory.RepoCount {
  const counts = DirectorySql.selectRepoCounts(context.sql, ownerId);
  const all =
    reader.kind === "all" ||
    (reader.kind === "account" &&
      reader.grant === null &&
      reader.tokenRepos === null &&
      reader.accounts.every((a) => seesAll(context, a)));
  return all
    ? { n: counts.total, of: "all" }
    : { n: counts.public, of: "public" };
}

/** What a token or a grant must hold to read whether a branch passes: the check, and what's on it. */
const CHECKS_NEED = ["checks", "issues", "pull_requests"] as const;

/** Rows by a condition, ranked for the reader (≤ `limit`; the caller's condition bounds them). */
function rankedWhere(
  context: Tenant.Context,
  reader: Directory.Reader,
  where: string,
  args: readonly (string | number)[],
  limit: number,
): DirectorySql.NamedRow[] {
  const rank = rankSql(reader);
  return context.sql
    .exec<DirectorySql.NamedRow>(
      "SELECT " +
        DirectorySql.NAMED_COLUMNS +
        ", COALESCE(o.login, '') AS ownerLogin, r.name_lc AS nameLc, " +
        rank.sql +
        " AS rank FROM repos AS r LEFT JOIN accounts AS o ON o.account_id = r.owner_id WHERE " +
        where +
        " ORDER BY r.repo_id LIMIT ?",
      ...rank.args,
      ...args,
      limit,
    )
    .toArray();
}

/**
 * `POST /directory/repos/by-name`: ≤ 100 names to the repositories the reader reads, as each Repo
 * would answer it: a public one its token or grant leaves out too, as a visitor.
 */
function byName(
  context: Tenant.Context,
  reader: Directory.Reader,
  names: readonly string[],
  now: number,
): Directory.ByNameAnswer {
  if (names.length > MAX_LIST_REPOS)
    throw new HttpError({
      status: 422,
      type: "too-many-names",
      message: "At most " + String(MAX_LIST_REPOS) + " names",
    });
  if (names.length === 0) return { repos: [] };
  const granted = grantedIds(reader, now);
  const rows = rankedWhere(
    context,
    reader,
    "r.name IN (" + names.map(() => "?").join(", ") + ")",
    names,
    MAX_SCAN,
  );
  const open = seesPublic(reader, now);
  const left = missing(reader);
  const seesChecks = !CHECKS_NEED.some((p) => left.has(p));
  return {
    repos: rows
      .filter((r) => listable(r, granted, open))
      .map((r) => ({
        ...entryWithin(reader, r, granted),
        // Its check, and the issue or pull request that's on it, title and all.
        // A public repository shows any credential what it shows a visitor.
        ...(seesChecks || r.visibility === "public"
          ? {
              checks:
                r.checks === null
                  ? null
                  : (JSON.parse(r.checks) as DefaultChecks.Val),
            }
          : {}),
      })),
  };
}

/** `?ids=`: 1 to MAX_LIST_REPOS of them. */
function idsIn(params: URLSearchParams): readonly number[] {
  const ids = (params.get("ids") ?? "").split(",").map(Number);
  if (
    ids.length > MAX_LIST_REPOS ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "ids: 1 to " + String(MAX_LIST_REPOS) + " ids",
    });
  return ids;
}

/** `GET /directory/repos/shown`: which of `?ids=` are public, and which of those have `publicStatuses` on. */
function shownRepos(
  context: Tenant.Context,
  params: URLSearchParams,
): Directory.ShownAnswer {
  const open = DirectorySql.selectShown(context.sql, idsIn(params));
  return {
    public: open.map((r) => r.id),
    shown: open.filter((r) => r.shown).map((r) => r.id),
  };
}

/**
 * The accounts an agent answers to, its maker first, up to the person or organization that started
 * them: as its home here keeps it, or as this Tenant heard of it when an agent made it. Undefined
 * where neither knows.
 */
const chainOf = (
  context: Tenant.Context,
  accountId: number,
): readonly number[] | undefined =>
  DirectorySql.selectChain(context.sql, accountId) ??
  MadeOps.of(context, accountId)?.chain;

/**
 * `GET /directory/repos/:repoId/agents`: which of `?ids=` have a role there, judged as their requests
 * are (reach-ops.ts judgedRank): no more than anyone in its chain has, so an agent whose person has
 * lost the repository goes with them. Being public gives none. One whose chain isn't known here is
 * ranked by its own role, as it was before chains were judged.
 */
function agentsWithRole(
  context: Tenant.Context,
  repoId: number,
  params: URLSearchParams,
): Directory.WithRoleAnswer {
  const options = { public: false, direct: true } as const;
  return {
    agents: idsIn(params).filter((id) => {
      const chain = chainOf(context, id);
      return (
        (chain === undefined
          ? MadeOps.rankOn(context, repoId, id, options)
          : ReachOps.judgedRank(context, repoId, [id, ...chain])) > 0
      );
    }),
  };
}

/**
 * `GET /directory/search`: the repositories the reader reaches whose name or description (or
 * only the one `in` names) holds each of `q`'s words, in any order, within the narrowing, in the search's order (directory-narrow.ts: tier by
 * how the name meets the words, then pushed newest first, then id) after the cursor. Visibility is
 * in the SQL, so a page is never short for rows the reader can't see. Each page reads the Tenant's
 * repositories once and sorts at most `limit + 1`; a first page asked to count counts once more, up
 * to MAX_SEARCH_COUNT.
 */
function search(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: string,
  narrow: Directory.SearchNarrow,
  cursor: string | null,
  limit: number,
  now: number,
): Directory.SearchAnswer {
  const at = cursor === null ? null : DirectoryNarrow.searchKeyOf(cursor);
  if (at === undefined) return contract("Bad cursor");
  const esc = (w: string): string => w.replace(/[\\%_]/g, (c) => "\\" + c);
  const words = DirectoryNarrow.searchWords(q);
  const phrase = esc(words.join(" "));
  const rank = rankSql(reader);
  const granted = grantedIds(reader, now);
  // The matches the reader may see: every page's and the count's. Each word matches somewhere,
  // in any order: one parameter however many words.
  const where: string[] = ["(" + rank.sql + ") > 0"];
  const args: (string | number)[] = [...rank.args];
  const holds = (column: string): string =>
    "COALESCE(" + column + ", '') LIKE '%' || w.value || '%' ESCAPE '\\'";
  if (words.length > 0) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM json_each(?) AS w WHERE NOT (" +
        (narrow.in === "name"
          ? holds("r.name")
          : narrow.in === "description"
            ? holds("r.description")
            : holds("r.name") + " OR " + holds("r.description")) +
        "))",
    );
    args.push(JSON.stringify(words.map(esc)));
  } else if (narrow.in === "description")
    where.push("r.description IS NOT NULL");
  if (granted !== null) {
    where.push("r.repo_id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(granted));
  }
  if (narrow.owner !== undefined) {
    where.push("lower(o.login) = ?");
    args.push(narrow.owner.toLowerCase());
  }
  if (narrow.pushed?.min !== undefined && narrow.pushed.min !== null) {
    where.push("r.pushed_at >= ?");
    args.push(narrow.pushed.min);
  }
  if (narrow.pushed?.max !== undefined && narrow.pushed.max !== null) {
    where.push("r.pushed_at <= ?");
    args.push(narrow.pushed.max);
  }
  const from =
    " FROM repos AS r LEFT JOIN accounts AS o ON o.account_id = r.owner_id WHERE " +
    where.join(" AND ");
  const tierSql =
    "CASE WHEN r.name_lc = ? THEN 0 WHEN r.name_lc LIKE ? ESCAPE '\\' THEN 1 " +
    "WHEN r.name_lc LIKE ? ESCAPE '\\' THEN 2 ELSE 3 END";
  const after =
    at === null
      ? ""
      : " WHERE tier > ? OR (tier = ? AND (pushed < ? OR (pushed = ? AND repoId > ?)))";
  const rows = context.sql
    .exec<DirectorySql.ListedRow & { readonly tier: number }>(
      "SELECT * FROM (SELECT " +
        DirectorySql.REPO_COLUMNS +
        ", COALESCE(o.login, '') AS ownerLogin, r.name_lc AS nameLc, " +
        rank.sql +
        " AS rank, " +
        tierSql +
        " AS tier, r.pushed_at AS pushed" +
        from +
        ")" +
        after +
        " ORDER BY tier, pushed DESC, repoId LIMIT ?",
      ...rank.args,
      words.join(" "),
      phrase + "%",
      "%" + phrase + "%",
      ...args,
      ...(at === null
        ? []
        : [at.tier, at.tier, at.pushedAt, at.pushedAt, at.repoId]),
      limit + 1,
    )
    .toArray();
  const repos = rows.slice(0, limit).map((r) => entry(reader, r));
  const last = repos.at(-1);
  const total =
    narrow.count === true && cursor === null
      ? countOf(
          context.sql
            .exec<{ readonly n: number }>(
              "SELECT COUNT(*) AS n FROM (SELECT 1" + from + " LIMIT ?)",
              ...args,
              MAX_SEARCH_COUNT + 1,
            )
            .one().n,
        )
      : undefined;
  return {
    repos,
    cursor:
      rows.length > limit && last !== undefined
        ? DirectoryNarrow.searchCursor(q, last)
        : null,
    ...(total === undefined ? {} : { total }),
  };
}

/** A count as the answer's total: past MAX_SEARCH_COUNT, capped there. */
const countOf = (n: number): Directory.SearchTotal =>
  n > MAX_SEARCH_COUNT
    ? { count: MAX_SEARCH_COUNT, capped: true }
    : { count: n, capped: false };

/** `DELETE /directory/repos/:repoId` (Repo's delete saga): the repository and its grants go. */
function unlist(
  context: Tenant.Context,
  repoId: number,
  cause: Audit.Cause | null,
): void {
  AuditActs.following(
    context,
    Date.now(),
    "repository-purged",
    () => {
      const removed = ViewsOps.repoGone(
        context,
        repoId,
        Date.now(),
        () => DirectorySql.removeRepo(context.sql, repoId) !== undefined,
      );
      if (removed)
        context.entity = {
          ...context.entity,
          epoch: TenantSql.bumpEpoch(context.sql),
        };
    },
    cause,
  );
}

/** `POST /directory/accounts/which`: ≤ 100 ids to the accounts held here. */
function accounts(
  context: Tenant.Context,
  ids: readonly number[],
): Directory.AccountsAnswer {
  if (ids.length > MAX_LIST_REPOS)
    throw new HttpError({
      status: 422,
      type: "too-many-ids",
      message: "At most " + String(MAX_LIST_REPOS) + " ids",
    });
  return {
    accounts: DirectorySql.selectAccounts(context.sql, ids).map((a) => ({
      accountId: a.accountId,
      login: a.login,
      kind: a.kind,
      name: a.name,
      ownerId: a.ownerId,
    })),
  };
}

export {
  accounts,
  byName,
  agentsWithRole,
  shownRepos,
  grantedIds as readerGrants,
  readerOn,
  listRepos,
  rankSql as readerRank,
  search,
  unlist,
  visible as readerSees,
};
