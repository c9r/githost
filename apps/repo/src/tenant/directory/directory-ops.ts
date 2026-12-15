// The directory aspect's ops: the Tenant's repositories as a principal reaches them (by the one
// rule, a public repository counting as read), or all of them for Account and Repo; and the
// accounts it holds, for display.
import { HttpError } from "@githost/lib/http-error";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantSql from "../tenant-sql.ts";
import * as ViewsOps from "../views/views-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as DirectorySql from "./directory-sql.ts";
import type * as Directory from "./directory.ts";
import { MAX_LIST_REPOS } from "./directory.ts";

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

/**
 * `GET /directory/repos`: the reader's repositories in the list's order, a page of at most `limit`,
 * scanning at most MAX_SCAN rows; `next` resumes after the last row scanned.
 */
function listRepos(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Directory.ListReposQuery,
  now: number,
): Directory.ListReposAnswer {
  const count =
    q.ownerId === null ? null : repoCount(context, reader, q.ownerId);
  const direction = q.direction ?? DEFAULT_DIRECTION[q.sort];
  const granted = grantedIds(reader, now);
  const rank = rankSql(reader);
  const repos: Directory.RepoEntry[] = [];
  let after = q.cursor === null ? null : keysetOf(q.sort, direction, q.cursor);
  let last: DirectorySql.ListedRow | undefined;
  let scanned = 0;
  while (repos.length < q.limit && scanned < MAX_SCAN) {
    const rows = DirectorySql.repoPage(context.sql, {
      ownerId: q.ownerId,
      sort: q.sort,
      direction,
      after,
      repoIds: granted,
      rank,
      limit: MAX_LIST_REPOS,
    });
    for (const r of rows) {
      last = r;
      scanned++;
      if (visible(r, granted)) repos.push(entry(reader, r));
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
  return {
    repos,
    next: last === undefined ? null : cursorOf(q.sort, direction, last),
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

/** Rows by a condition, ranked for the reader (≤ `limit`; the caller's condition bounds them). */
function rankedWhere(
  context: Tenant.Context,
  reader: Directory.Reader,
  where: string,
  args: readonly (string | number)[],
  limit: number,
): DirectorySql.ListedRow[] {
  const rank = rankSql(reader);
  return context.sql
    .exec<DirectorySql.ListedRow>(
      "SELECT " +
        DirectorySql.REPO_COLUMNS +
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

/** `POST /directory/repos/by-name`: ≤ 100 names to the repositories the reader reaches. */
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
  return {
    repos: rows.filter((r) => visible(r, granted)).map((r) => entry(reader, r)),
  };
}

/** `GET /directory/search`: names containing `q`, the reader's reach only, by id after the cursor. */
function search(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: string,
  cursor: string | null,
  limit: number,
  now: number,
): Directory.SearchAnswer {
  const after = cursor === null ? 0 : Number(cursor);
  if (!Number.isSafeInteger(after)) return contract("Bad cursor");
  const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const granted = grantedIds(reader, now);
  const rows = rankedWhere(
    context,
    reader,
    "r.repo_id > ? AND r.name LIKE ? ESCAPE '\\'",
    [after, like],
    MAX_SCAN,
  );
  const repos: Directory.RepoEntry[] = [];
  let last = after;
  for (const r of rows) {
    last = r.repoId;
    if (visible(r, granted)) repos.push(entry(reader, r));
    if (repos.length === limit) break;
  }
  const more = repos.length === limit || rows.length === MAX_SCAN;
  return { repos, cursor: more ? String(last) : null };
}

/** `DELETE /directory/repos/:repoId` (Repo's delete saga): the repository and its grants go. */
function unlist(context: Tenant.Context, repoId: number): void {
  context.storage.transactionSync(() => {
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
  });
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
  grantedIds as readerGrants,
  listRepos,
  rankSql as readerRank,
  search,
  unlist,
  visible as readerSees,
};
