// The directory aspect's ops: the Tenant's repositories as a principal reaches them (by the one
// rule, a public repository counting as read), or all of them for Account and Repo; and the
// accounts it holds, for display.
import { HttpError } from "../../lib/http-error.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantSql from "../tenant-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as DirectorySql from "./directory-sql.ts";
import {
  MAX_LIST_REPOS,
  type AccountsAnswer,
  type ByNameAnswer,
  type ListReposAnswer,
  type RepoEntry,
  type SearchAnswer,
} from "./directory.ts";

/** Most rows one listing scans to fill a page for a principal: a bounded read, never one that grows. */
const MAX_SCAN = 2000;

function entry(context: Tenant.Context, r: DirectorySql.RepoRow): RepoEntry {
  return {
    repoId: r.repoId,
    name: r.name,
    ownerId: r.ownerId,
    ownerLogin: DirectorySql.selectAccount(context.sql, r.ownerId)?.login ?? "",
    visibility: r.visibility,
  };
}

/** Whether the reader (null: all of them, for a service) reaches the repository. */
function reaches(
  context: Tenant.Context,
  reader: number | null,
  repoId: number,
): boolean {
  return (
    reader === null ||
    ReachSql.rankOn(context.sql, repoId, reader, {
      public: true,
      direct: true,
    }) > 0
  );
}

/** `GET /directory/repos`: by id after `after`; the reader's reach only, scanning ≤ MAX_SCAN rows. */
function listRepos(
  context: Tenant.Context,
  reader: number | null,
  after: number,
  limit: number,
): ListReposAnswer {
  const repos: RepoEntry[] = [];
  let cursor = after;
  let scanned = 0;
  while (repos.length < limit && scanned < MAX_SCAN) {
    const rows = DirectorySql.listRepos(context.sql, cursor, MAX_LIST_REPOS);
    for (const r of rows) {
      cursor = r.repoId;
      scanned++;
      if (reaches(context, reader, r.repoId)) repos.push(entry(context, r));
      if (repos.length === limit) break;
    }
    if (rows.length < MAX_LIST_REPOS)
      return { repos, next: repos.length === limit ? cursor : null };
  }
  return { repos, next: cursor };
}

/** `POST /directory/repos/by-name`: ≤ 100 names to the repositories the reader reaches. */
function byName(
  context: Tenant.Context,
  reader: number | null,
  names: readonly string[],
): ByNameAnswer {
  if (names.length > MAX_LIST_REPOS)
    throw new HttpError({
      status: 422,
      type: "too-many-names",
      message: "At most " + String(MAX_LIST_REPOS) + " names",
    });
  if (names.length === 0) return { repos: [] };
  const rows = context.sql
    .exec<DirectorySql.RepoRow>(
      "SELECT " +
        DirectorySql.REPO_COLUMNS +
        " FROM repos AS r WHERE r.name IN (" +
        names.map(() => "?").join(", ") +
        ") ORDER BY r.repo_id",
      ...names,
    )
    .toArray();
  return {
    repos: rows
      .filter((r) => reaches(context, reader, r.repoId))
      .map((r) => entry(context, r)),
  };
}

/** `GET /directory/search`: names containing `q`, the reader's reach only, by id after the cursor. */
function search(
  context: Tenant.Context,
  reader: number | null,
  q: string,
  cursor: string | null,
  limit: number,
): SearchAnswer {
  const after = cursor === null ? 0 : Number(cursor);
  if (!Number.isSafeInteger(after))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Bad cursor",
    });
  const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const rows = context.sql
    .exec<DirectorySql.RepoRow>(
      "SELECT " +
        DirectorySql.REPO_COLUMNS +
        " FROM repos AS r WHERE r.repo_id > ? AND r.name LIKE ? ESCAPE '\\' " +
        "ORDER BY r.repo_id LIMIT ?",
      after,
      like,
      MAX_SCAN,
    )
    .toArray();
  const repos: RepoEntry[] = [];
  let last = after;
  for (const r of rows) {
    last = r.repoId;
    if (reaches(context, reader, r.repoId)) repos.push(entry(context, r));
    if (repos.length === limit) break;
  }
  const more = repos.length === limit || rows.length === MAX_SCAN;
  return { repos, cursor: more ? String(last) : null };
}

/** `DELETE /directory/repos/:repoId` (Repo's delete saga): the repository and its grants go. */
function unlist(context: Tenant.Context, repoId: number): void {
  context.storage.transactionSync(() => {
    if (DirectorySql.removeRepo(context.sql, repoId) !== undefined)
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
): AccountsAnswer {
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

export { accounts, byName, listRepos, search, unlist };
