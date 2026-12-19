// The directory's reads (program design/directory.md): every name and id the fronts and the
// Domains resolve, each one D1 query (or one batch when composed). No function here writes:
// the writes are accounts-d1 (auth) and repos-d1 (repo), and a test keeps the fronts to this
// module. Lookups are case-insensitive by login and name; ids are permanent.

import { batch, primary, query, type Query, type Reads } from "./d1.ts";

// What a front needs to call the reads, so it imports this module only (d1 is the writers').
export {
  BOOKMARK_HEADER,
  batch,
  bookmark,
  primary,
  reads,
  type D1Like,
  type Query,
  type Reads,
} from "./d1.ts";

/** The most ids or names one lookup takes (a list larger than this is refused, never cut). */
export const MAX_LOOKUP = 100;

/**
 * First id of owned agents' blocks: ids at or above it name an agent through its owner's DO. People,
 * organizations and agents all stay under 2^31, because GitHub's GraphQL `databaseId` is an `Int`
 * (32-bit signed), and `gh` asks it of every assignee, author and reviewer: an agent's id past it
 * fails the whole query.
 */
export const AGENT_IDS = 2 ** 30;
/** Ids in one block. */
export const BLOCK_SIZE = 1024;
/** The largest agent id given out: GraphQL's largest `Int`. */
export const MAX_AGENT_ID = 2 ** 31 - 1;
/**
 * Where blocks started before agents' ids were kept under 2^31. Agents made then keep their ids, and
 * their blocks (block numbers are never reused) still map back to their owners from here.
 */
export const LEGACY_AGENT_IDS = 2 ** 40;
/** Block numbers there is room for under MAX_AGENT_ID. */
export const MAX_ID_BLOCKS = (MAX_AGENT_ID + 1 - AGENT_IDS) / BLOCK_SIZE;

export type AccountType = "User" | "Organization";

/** A person or an organization, as the directory names it. */
export interface DirectoryAccount {
  readonly id: number;
  readonly login: string;
  readonly type: AccountType;
  readonly createdAt: number;
  readonly creatorId: number | undefined;
  readonly revoked: boolean;
  readonly retiredAt: number | undefined;
  /** Bumped by each rename. */
  readonly loginV: number;
}

interface AccountRow {
  id: number;
  login: string;
  type: AccountType;
  created_at: number;
  creator_id: number | null;
  revoked: number;
  retired_at: number | null;
  login_v: number;
}

const ACCOUNT_COLUMNS =
  "a.id, a.login, a.type, a.created_at, a.creator_id, a.revoked, a.retired_at, a.login_v";

const account = (r: AccountRow): DirectoryAccount => ({
  id: r.id,
  login: r.login,
  type: r.type,
  createdAt: r.created_at,
  creatorId: r.creator_id ?? undefined,
  revoked: r.revoked === 1,
  retiredAt: r.retired_at ?? undefined,
  loginV: r.login_v,
});

/** A lookup asked for more than MAX_LOOKUP at once. */
export class TooMany extends Error {
  override name = "TooMany";
  readonly asked: number;
  constructor(asked: number) {
    super(
      "at most " +
        String(MAX_LOOKUP) +
        " at once (asked " +
        String(asked) +
        ")",
    );
    this.asked = asked;
  }
}

function capped<T>(xs: readonly T[]): readonly T[] {
  if (xs.length > MAX_LOOKUP) throw new TooMany(xs.length);
  return xs;
}

/** Accounts by id: one query. Ids not found (or owned agents') are left out. */
export function accountsByIdsQuery(
  ids: readonly number[],
): Query<AccountRow[]> {
  return accountsIn(capped(ids));
}

/** accountsByIdsQuery for a list its caller bounds (namedByIds: MAX_NAMED). */
function accountsIn(ids: readonly number[]): Query<AccountRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      " FROM accounts a WHERE a.id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(ids)],
  };
}

export async function accountsByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryAccount>> {
  if (ids.length === 0) return new Map();
  const rows = await query(r, accountsByIdsQuery([...new Set(ids)]));
  return new Map(rows.map((x) => [x.id, account(x)]));
}

/**
 * Accounts by login, any case: one query. An old login that redirects resolves to the account
 * that now goes by another, so a lookup never fails over a rename.
 */
export function accountsByLoginsQuery(
  logins: readonly string[],
): Query<(AccountRow & { asked: string })[]> {
  return {
    sql:
      "WITH asked (lc) AS (SELECT DISTINCT lower(value) FROM json_each(?)) " +
      "SELECT asked.lc AS asked, " +
      ACCOUNT_COLUMNS +
      " FROM asked JOIN accounts a ON a.login_lc = asked.lc " +
      "UNION ALL SELECT asked.lc AS asked, " +
      ACCOUNT_COLUMNS +
      " FROM asked JOIN owner_redirects o ON o.login_lc = asked.lc " +
      "JOIN accounts a ON a.id = o.account_id " +
      "WHERE NOT EXISTS (SELECT 1 FROM accounts x WHERE x.login_lc = asked.lc)",
    params: [JSON.stringify(capped(logins))],
  };
}

/** By lower-cased login asked; a renamed account's entry names it by its current login. */
export async function accountsByLogins(
  r: Reads,
  logins: readonly string[],
): Promise<Map<string, DirectoryAccount>> {
  if (logins.length === 0) return new Map();
  const rows = await query(r, accountsByLoginsQuery(logins));
  return new Map(rows.map((x) => [x.asked, account(x)]));
}

export async function accountByLogin(
  r: Reads,
  login: string,
): Promise<DirectoryAccount | undefined> {
  return (await accountsByLogins(r, [login])).get(login.toLowerCase());
}

/** A live repository as the directory names it. */
export interface DirectoryRepo {
  readonly id: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly ownerType: AccountType;
  readonly name: string;
  readonly createdAt: number;
  /** The owner's login generation, for caches keyed by name. */
  readonly ownerLoginV: number;
  /** True when the name asked for is an old one that redirects here. */
  readonly redirected: boolean;
}

interface RepoRow {
  id: number;
  owner_id: number;
  owner: string;
  owner_type: AccountType;
  name: string;
  created_at: number;
  login_v: number;
  redirected: number;
}

const repo = (x: RepoRow): DirectoryRepo => ({
  id: x.id,
  ownerId: x.owner_id,
  owner: x.owner,
  ownerType: x.owner_type,
  name: x.name,
  createdAt: x.created_at,
  ownerLoginV: x.login_v,
  redirected: x.redirected === 1,
});

const REPO_COLUMNS =
  "r.id, r.owner_id, a.login AS owner, a.type AS owner_type, r.name, r.created_at, a.login_v";

/**
 * `owner/name`, any case, to a ready repository: the owner by login or an old login, then the
 * name or an old name. One statement, every step indexed. Pending and deleting rows aren't found.
 */
export function repoByNameQuery(owner: string, name: string): Query<RepoRow[]> {
  const o = owner.toLowerCase();
  const n = name.toLowerCase();
  return {
    sql:
      "WITH own (id) AS (SELECT id FROM accounts WHERE login_lc = ? " +
      "UNION ALL SELECT account_id FROM owner_redirects WHERE login_lc = ? " +
      "AND NOT EXISTS (SELECT 1 FROM accounts WHERE login_lc = ?) LIMIT 1) " +
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM own JOIN repos r ON r.owner_id = own.id AND r.name_lc = ? " +
      "JOIN accounts a ON a.id = r.owner_id WHERE r.state = 'ready' " +
      "UNION ALL SELECT " +
      REPO_COLUMNS +
      ", 1 AS redirected FROM own JOIN repo_redirects d ON d.owner_id = own.id AND d.name_lc = ? " +
      "JOIN repos r ON r.id = d.repo_id JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.state = 'ready' AND NOT EXISTS (SELECT 1 FROM repos x WHERE x.owner_id = own.id " +
      "AND x.name_lc = ? AND x.state = 'ready') LIMIT 1",
    params: [o, o, o, n, n, n],
  };
}

/**
 * Whether `owner/name` (as repoByName finds it) is a repository's wiki, which GitHub's REST doesn't
 * answer as a repository. Asked only for a name ending `.wiki`: an ordinary repository may still have
 * one it took before wikis. One subrequest.
 */
export async function isWikiNamed(
  r: Reads,
  owner: string,
  name: string,
): Promise<boolean> {
  const named = repoByNameQuery(owner, name);
  const rows = await query<{ wiki_of: number | null }>(r, {
    sql: `SELECT w.wiki_of FROM repos w WHERE w.id = (SELECT id FROM (${named.sql}))`,
    params: named.params,
  });
  return (rows[0]?.wiki_of ?? null) !== null;
}

export async function repoByName(
  r: Reads,
  owner: string,
  name: string,
): Promise<DirectoryRepo | undefined> {
  const [row] = await query(r, repoByNameQuery(owner, name));
  return row === undefined ? undefined : repo(row);
}

/**
 * Up to MAX_LOOKUP `owner/name`s, each as repoByName finds it (an old name too), in order: one
 * batch, one subrequest. Undefined where none is found.
 */
export async function reposByNames(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
): Promise<(DirectoryRepo | undefined)[]> {
  if (names.length > MAX_LOOKUP) throw new TooMany(names.length);
  const rows = await batch(
    r,
    names.map((n) => repoByNameQuery(n.owner, n.name)),
  );
  return rows.map((found) => {
    const [row] = found;
    return row === undefined ? undefined : repo(row);
  });
}

/**
 * reposByNames and reposByIds together, in one batch (one subrequest): ≤ MAX_LOOKUP names and ids
 * in all. A name undefined where none is found; an id absent where none is ready.
 */
export async function reposByNamesAndIds(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  ids: readonly number[],
): Promise<{
  byName: (DirectoryRepo | undefined)[];
  byId: Map<number, DirectoryRepo>;
}> {
  if (names.length + ids.length > MAX_LOOKUP)
    throw new TooMany(names.length + ids.length);
  const unique = [...new Set(ids)];
  const rows = await batch(r, [
    ...names.map((n) => repoByNameQuery(n.owner, n.name)),
    ...(unique.length === 0 ? [] : [reposByIdsQuery(unique)]),
  ]);
  return {
    byName: rows.slice(0, names.length).map((found) => {
      const [row] = found;
      return row === undefined ? undefined : repo(row);
    }),
    byId: new Map((rows[names.length] ?? []).map((x) => [x.id, repo(x)])),
  };
}

/**
 * reposByNamesAndIds, with the accounts and owned agents `logins` name (their ids, by lower-cased
 * login; retired agents too when asked): still one batch, so a GraphQL request's searches cost nothing
 * more to open.
 */
export async function reposNamesIdsAndLogins(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  ids: readonly number[],
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Promise<{
  byName: (DirectoryRepo | undefined)[];
  byId: Map<number, DirectoryRepo>;
  logins: Map<string, number>;
}> {
  if (logins.length === 0)
    return { ...(await reposByNamesAndIds(r, names, ids)), logins: new Map() };
  if (names.length + ids.length > MAX_LOOKUP)
    throw new TooMany(names.length + ids.length);
  const [people, agents, byIds, ...byNames] = await batch(r, [
    accountsByLoginsQuery(logins),
    agentsByLoginsQuery(logins, which),
    reposByIdsQuery([...new Set(ids)]),
    ...names.map((n) => repoByNameQuery(n.owner, n.name)),
  ] as const);
  return {
    byName: byNames.map(([row]) => (row === undefined ? undefined : repo(row))),
    byId: new Map(byIds.map((x) => [x.id, repo(x)])),
    logins: new Map([
      ...agents.map((x): [string, number] => [x.asked, x.id]),
      ...people.map((x): [string, number] => [x.asked, x.id]),
    ]),
  };
}

/** Ready repositories by id, with their owners' names: one query. */
export function reposByIdsQuery(ids: readonly number[]): Query<RepoRow[]> {
  return {
    sql:
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.id IN (SELECT value FROM json_each(?)) AND r.state = 'ready'",
    params: [JSON.stringify(capped(ids))],
  };
}

export async function reposByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, DirectoryRepo>> {
  if (ids.length === 0) return new Map();
  const rows = await query(r, reposByIdsQuery([...new Set(ids)]));
  return new Map(rows.map((x) => [x.id, repo(x)]));
}

/** One page of an owner's ready repositories by name, after `after` (exclusive); one more than `limit` says there's a next. */
export function ownerReposQuery(
  ownerId: number,
  after: string,
  limit: number,
): Query<RepoRow[]> {
  return {
    sql:
      "SELECT " +
      REPO_COLUMNS +
      ", 0 AS redirected FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.owner_id = ? AND r.state = 'ready' AND r.name_lc > ? " +
      "ORDER BY r.name_lc LIMIT ?",
    params: [ownerId, after.toLowerCase(), Math.min(limit, MAX_LOOKUP) + 1],
  };
}

/** A page of items and the key the next page starts after, if there is one. */
export interface KeyedPage<T> {
  readonly items: readonly T[];
  readonly next: string | undefined;
}

export async function ownerRepos(
  r: Reads,
  ownerId: number,
  after: string,
  limit: number,
): Promise<KeyedPage<DirectoryRepo>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, ownerReposQuery(ownerId, after, n));
  const items = rows.slice(0, n).map(repo);
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.name.toLowerCase()
        : undefined,
  };
}

/** A repository in its restore window, for its owner's deleted list. */
export interface DeletedRepo {
  readonly id: number;
  readonly ownerId: number;
  readonly name: string;
  readonly createdAt: number;
  /** When it was deleted: restorable until this plus the window (RESTORE_WINDOW_MS). */
  readonly deletedAt: number;
  /** Who deleted it: an account id, or null (no one, as a retirement, or before this was kept). */
  readonly deletedBy: number | null;
  /** That account's login, joined in the same query; null with no deleter. */
  readonly deletedByLogin: string | null;
}

interface DeletedRepoRow {
  id: number;
  owner_id: number;
  name: string;
  created_at: number;
  at: number;
  deleted_by: number | null;
  deleted_by_login: string | null;
}

/** Where a deleted list's page starts: before this deletion (its time, then its id). */
export interface DeletedCursor {
  readonly at: number;
  readonly id: number;
}

/**
 * One page of an owner's deleted repositories, newest deletion first, before `before` (a keyset on
 * repos_deleted); one more than `limit` says there's a next. A wiki isn't listed: it's deleted and
 * brought back with its repository. These are names hidden everywhere
 * else: the front that calls it shows them only to the owner or an organization's admin.
 */
export function deletedReposQuery(
  ownerId: number,
  before: DeletedCursor | undefined,
  limit: number,
  skip = 0,
): Query<DeletedRepoRow[]> {
  const at = before?.at ?? Number.MAX_SAFE_INTEGER;
  const id = before?.id ?? Number.MAX_SAFE_INTEGER;
  return {
    sql:
      "SELECT r.id, r.owner_id, r.name, r.created_at, r.at, r.deleted_by, a.login AS deleted_by_login " +
      "FROM repos r LEFT JOIN accounts a ON a.id = r.deleted_by " +
      "WHERE r.owner_id = ? AND r.state = 'deleted' AND r.wiki_of IS NULL AND (r.at < ? OR (r.at = ? AND r.id < ?)) " +
      "ORDER BY r.at DESC, r.id DESC LIMIT ? OFFSET ?",
    params: [ownerId, at, at, id, Math.min(limit, MAX_LOOKUP) + 1, skip],
  };
}

/** A page of deleted repositories, and where the next starts (none when done). */
export interface DeletedPage {
  readonly items: readonly DeletedRepo[];
  readonly next: DeletedCursor | undefined;
}

/** An owner's deleted repositories, newest first: one page, and where the next starts. */
export async function deletedRepos(
  r: Reads,
  ownerId: number,
  before: DeletedCursor | undefined,
  limit: number,
  skip = 0,
): Promise<DeletedPage> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, deletedReposQuery(ownerId, before, n, skip));
  const items = rows.slice(0, n).map((x) => ({
    id: x.id,
    ownerId: x.owner_id,
    name: x.name,
    createdAt: x.created_at,
    deletedAt: x.at,
    deletedBy: x.deleted_by,
    deletedByLogin: x.deleted_by_login,
  }));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? { at: last.deletedAt, id: last.id }
        : undefined,
  };
}

/**
 * The site administrators whose login is after `after` (exclusive; "" from the start) and at most
 * `through` (inclusive; null: to the end), by login, at most `limit` (≤ MAX_LOOKUP): what a Users
 * page adds within the range of logins its Tenant answered, in the same batch as its names.
 */
export function siteAdminsBetweenQuery(
  after: string,
  through: string | null,
  limit: number,
): Query<AccountRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      " FROM accounts a WHERE a.site_admin = 1 AND a.login_lc > ?" +
      (through === null ? "" : " AND a.login_lc <= ?") +
      " ORDER BY a.login_lc LIMIT ?",
    params:
      through === null
        ? [after.toLowerCase(), Math.min(limit, MAX_LOOKUP)]
        : [
            after.toLowerCase(),
            through.toLowerCase(),
            Math.min(limit, MAX_LOOKUP),
          ],
  };
}

export async function siteAdminsBetween(
  r: Reads,
  after: string,
  through: string | null,
  limit: number,
): Promise<readonly DirectoryAccount[]> {
  return (await query(r, siteAdminsBetweenQuery(after, through, limit))).map(
    account,
  );
}

/** An account on the administrators' list: with how many ready repositories it owns. */
export interface CountedAccount extends DirectoryAccount {
  readonly reposCount: number;
}

type CountedRow = AccountRow & { repos_count: number };

/**
 * Top-level accounts by login, after `after` (exclusive), optionally one type: the administrators'
 * list, each with its repository count (repo_counts, kept by triggers: one indexed row each).
 */
export function accountsPageQuery(
  after: string,
  limit: number,
  type?: AccountType,
): Query<CountedRow[]> {
  return {
    sql:
      "SELECT " +
      ACCOUNT_COLUMNS +
      ", COALESCE(c.n, 0) AS repos_count FROM accounts a LEFT JOIN repo_counts c ON c.owner_id = a.id " +
      "WHERE a.login_lc > ?" +
      (type === undefined ? "" : " AND a.type = ?") +
      " ORDER BY a.login_lc LIMIT ?",
    params:
      type === undefined
        ? [after.toLowerCase(), Math.min(limit, MAX_LOOKUP) + 1]
        : [after.toLowerCase(), type, Math.min(limit, MAX_LOOKUP) + 1],
  };
}

export async function accountsPage(
  r: Reads,
  after: string,
  limit: number,
  type?: AccountType,
): Promise<KeyedPage<CountedAccount>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, accountsPageQuery(after, n, type));
  const items = rows
    .slice(0, n)
    .map((row) => ({ ...account(row), reposCount: row.repos_count }));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.login.toLowerCase()
        : undefined,
  };
}

/**
 * Every owned agent by `owner/name` (its owner's login, then its name, in any case), after `after`
 * (exclusive: a key `next` gave, `<owner login lowered>/<name lowered>`, or "" for the first): the
 * administrators' list of agents. One query: the owners in login order, each one's agents by its
 * (owner_id, name_lc) index. Retired agents are left out, as Settings › Agents leaves them: their
 * rows stay only so history still names them.
 */
export function agentsPageQuery(
  after: string,
  limit: number,
): Query<AgentRow[]> {
  const key = after.toLowerCase();
  const slash = key.indexOf("/");
  const owner = slash === -1 ? key : key.slice(0, slash);
  const name = slash === -1 ? "" : key.slice(slash + 1);
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.created_at, g.placeholder, r.repos " +
      "FROM accounts a JOIN agents g ON g.owner_id = a.id LEFT JOIN agent_reach r ON r.id = g.id AND r.owner_id = g.owner_id " +
      // A range on login_lc (its index walks the owners in order), then past the key's name.
      "WHERE a.login_lc >= ? AND (a.login_lc > ? OR g.name_lc > ?) AND g.retired_at IS NULL " +
      "ORDER BY a.login_lc, g.name_lc LIMIT ?",
    params: [owner, owner, name, Math.min(limit, MAX_LOOKUP) + 1],
  };
}

export async function agentsPage(
  r: Reads,
  after: string,
  limit: number,
): Promise<KeyedPage<DirectoryAgent>> {
  const n = Math.min(limit, MAX_LOOKUP);
  const rows = await query(r, agentsPageQuery(after, n));
  const items = rows.slice(0, n).map(agent);
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? last.login.toLowerCase()
        : undefined,
  };
}

/** One repository's tenant, by id (none when it has no row): for a front's batch. */
/** Whether `ownerId` has an agent named `name`, retired or not (agents and teams share `@owner/x`). */
export function agentNamedQuery(
  ownerId: number,
  name: string,
): Query<{ id: number }[]> {
  return {
    sql: "SELECT id FROM agents WHERE owner_id = ? AND name_lc = ? LIMIT 1",
    params: [ownerId, name.toLowerCase()],
  };
}

export async function agentNamed(
  r: Reads,
  ownerId: number,
  name: string,
): Promise<boolean> {
  return (await query(r, agentNamedQuery(ownerId, name))).length > 0;
}

/** Where a message's recipient stands in the directory (messageEnds). */
export interface MessageEnds {
  /** The recipient's root: a person's is its own id, an agent's its owner's. */
  readonly root: number;
}

/**
 * Whether a message reaches the account, and its root: anyone may message any person or agent
 * (#105). Undefined for an organization, a revoked agent, or no such account. A retired agent has its
 * root still: its Inbox passes a message on. One query.
 */
export async function messageEnds(
  r: Reads,
  id: number,
): Promise<MessageEnds | undefined> {
  const rows = await query<{ root: number }>(r, {
    sql: isAgentId(id)
      ? "SELECT a.owner_id AS root FROM agents a WHERE a.id = ? AND (a.revoked = 0 OR a.retired_at IS NOT NULL)"
      : "SELECT a.id AS root FROM accounts a WHERE a.id = ? AND a.type = 'User'",
    params: [id],
  });
  const [row] = rows;
  return row === undefined ? undefined : { root: row.root };
}

export function repoTenantQuery(repoId: number): Query<{ tenant: number }[]> {
  return {
    sql: "SELECT tenant FROM repo_tenants WHERE id = ?",
    params: [repoId],
  };
}

/** The tenant of each account and repository asked: one batch. */
export async function tenantsOf(
  r: Reads,
  accounts: readonly number[],
  repos: readonly number[],
): Promise<{ accounts: Map<number, number>; repos: Map<number, number> }> {
  const ofAccounts: Query<{ id: number; tenant: number }[]> = {
    sql: "SELECT id, tenant FROM account_tenants WHERE id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(accounts))],
  };
  const ofRepos: Query<{ id: number; tenant: number }[]> = {
    sql: "SELECT id, tenant FROM repo_tenants WHERE id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(repos))],
  };
  const [a, p] = await batch(r, [ofAccounts, ofRepos]);
  return {
    accounts: new Map(a.map((x) => [x.id, x.tenant])),
    repos: new Map(p.map((x) => [x.id, x.tenant])),
  };
}

/** Whether an id names an owned agent (its owner's DO knows it), not a directory account. */
export const isAgentId = (id: number): boolean => id >= AGENT_IDS;

/** The block an owned agent's id falls in, from either range it was given out in. */
export const blockOf = (id: number): number =>
  Math.floor(
    (id - (id >= LEGACY_AGENT_IDS ? LEGACY_AGENT_IDS : AGENT_IDS)) / BLOCK_SIZE,
  );

/** The owners of owned agents' ids, by id: one query. Ids below AGENT_IDS are left out. */
export async function ownersOfAgents(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, number>> {
  const agents = [...new Set(ids)].filter(isAgentId);
  if (agents.length === 0) return new Map();
  const blocks = [...new Set(agents.map(blockOf))];
  const rows = await query<{ b: number; owner_id: number }>(r, {
    sql: "SELECT b, owner_id FROM id_blocks WHERE b IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(capped(blocks))],
  });
  const owner = new Map(rows.map((x) => [x.b, x.owner_id]));
  const out = new Map<number, number>();
  for (const id of agents) {
    const o = owner.get(blockOf(id));
    if (o !== undefined) out.set(id, o);
  }
  return out;
}

/**
 * An owned agent, as the display index names it (design/directory.md, "Agents' names"): derived,
 * never authority; the owner's Account object decides. `login` is `owner/name`.
 */
export interface DirectoryAgent {
  readonly id: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly ownerType: AccountType;
  readonly name: string;
  readonly login: string;
  readonly retiredAt: number | undefined;
  /** Its credentials are revoked (a display copy of its owner's list: live again on restore). */
  readonly revoked: boolean;
  /** When it was made; undefined for an agent copied here before the directory kept it. */
  readonly createdAt: number | undefined;
  /**
   * A placeholder for an identity from before githost (an import's author): retired from the start,
   * never an agent that acted here. Bylines read it as "imported".
   */
  readonly placeholder: boolean;
}

interface AgentRow {
  id: number;
  owner_id: number;
  owner: string;
  owner_type: AccountType;
  name: string;
  retired_at: number | null;
  revoked: number;
  created_at: number | null;
  placeholder: number;
  /** How many repositories it reaches, as its home last counted (null until counted). */
  repos?: number | null;
}

const agent = (x: AgentRow): DirectoryAgent => ({
  id: x.id,
  ownerId: x.owner_id,
  owner: x.owner,
  ownerType: x.owner_type,
  name: x.name,
  login: x.owner + "/" + x.name,
  retiredAt: x.retired_at ?? undefined,
  revoked: x.revoked === 1,
  createdAt: x.created_at ?? undefined,
  placeholder: x.placeholder === 1,
});

/**
 * An owner's placeholder agents among `names` (any case; ≤ MAX_LOOKUP): its imported identities, by
 * name lowercased, for an import that credits an old author to its placeholder and never to a real
 * agent of that name. One query.
 */
export function placeholdersByNamesQuery(
  ownerId: number,
  names: readonly string[],
): Query<{ id: number; name_lc: string }[]> {
  return {
    sql:
      "SELECT id, name_lc FROM agents WHERE owner_id = ? AND placeholder = 1 " +
      "AND name_lc IN (SELECT value FROM json_each(?))",
    params: [
      ownerId,
      JSON.stringify(capped(names.map((n) => n.toLowerCase()))),
    ],
  };
}

export async function placeholdersByNames(
  r: Reads,
  ownerId: number,
  names: readonly string[],
): Promise<Map<string, number>> {
  if (names.length === 0) return new Map();
  const rows = await query(r, placeholdersByNamesQuery(ownerId, names));
  return new Map(rows.map((x) => [x.name_lc, x.id]));
}

/** Owned agents by id, with their owners' logins: one query. Ids not indexed are left out. */
export function agentsByIdsQuery(ids: readonly number[]): Query<AgentRow[]> {
  return agentsIn(capped(ids));
}

/** agentsByIdsQuery for a list its caller bounds (namedByIds: MAX_NAMED). */
function agentsIn(ids: readonly number[]): Query<AgentRow[]> {
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.created_at, g.placeholder " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(ids)],
  };
}

/**
 * Who a CI job's token (its GITHUB_TOKEN) writes as, wherever a row names its author by id. No
 * account has this id, so it holds no role, joins nothing and is told nothing: it's only a name to
 * show. Repo alone writes it, for a caller that is a job (repo's acting.ts).
 */
export const JOB_ID = -1;
/** Its name, as GitHub's: workflows and actions look for it. */
export const JOB_LOGIN = "github-actions[bot]";
/**
 * Who githost's own check runs are by (the `overlaps` check, MECHANISMS.md §5), as an App's are on
 * GitHub. Like JOB_ID it's no account's: it holds no role and is told nothing, and since only its
 * creator may update a check run, no person or agent can rewrite what githost reported.
 */
export const GITHOST_ID = -2;
export const GITHOST_LOGIN = "githost[bot]";
/**
 * Who a repository's mods write as: its own mods bot, which is no account either. The row's
 * repository says which repository's it is.
 */
export const MODS_ID = -3;
/** Its name. auth reserves `githost-mods`, so no account can pass for it. */
export const MODS_LOGIN = "githost-mods[bot]";

/** What an id that isn't an owned agent's names: an account, or a built-in bot (BUILTIN_BOTS). */
export interface NamedAccount extends Omit<DirectoryAccount, "type"> {
  readonly type: AccountType | "Bot";
}

const jobAccount: NamedAccount = {
  id: JOB_ID,
  login: JOB_LOGIN,
  type: "Bot",
  createdAt: 0,
  creatorId: undefined,
  revoked: false,
  retiredAt: undefined,
  loginV: 0,
};

const githostAccount: NamedAccount = {
  ...jobAccount,
  id: GITHOST_ID,
  login: GITHOST_LOGIN,
};

const modsAccount: NamedAccount = {
  ...jobAccount,
  id: MODS_ID,
  login: MODS_LOGIN,
};

const BUILTIN_BOTS: readonly NamedAccount[] = [
  jobAccount,
  githostAccount,
  modsAccount,
];

/** Whether `id` is one of the built-in bots (JOB_ID, GITHOST_ID, MODS_ID): a name only, with no row. */
export const isBuiltinBot = (id: number): boolean =>
  BUILTIN_BOTS.some((b) => b.id === id);

/** The built-in bot `id` is, or undefined: for a page that names ids itself. */
export const builtinBot = (id: number): NamedAccount | undefined =>
  BUILTIN_BOTS.find((b) => b.id === id);
/** Whether `login` is a built-in bot's: it has no page to link to, and is no one's agent. */
export const isBuiltinLogin = (login: string): boolean =>
  BUILTIN_BOTS.some((b) => b.login === login);

/** Who a page's ids name: directory accounts and owned agents. */
export interface Named {
  readonly accounts: Map<number, NamedAccount>;
  readonly agents: Map<number, DirectoryAgent>;
}

/** The most distinct ids namedByIds names in one batch (past it, TooMany: refused, never cut). */
export const MAX_NAMED = 2000;

/**
 * Accounts and owned agents by id, split by isAgentId: one batch (one subrequest; none for none),
 * at most MAX_NAMED ids in all. What a front calls to name the people on a page: a page of 100
 * issues names its authors, assignees and closers, past MAX_LOOKUP.
 */
export async function namedByIds(
  r: Reads,
  ids: readonly number[],
): Promise<Named> {
  const unique = [...new Set(ids)];
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const people = unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id));
  const owned = unique.filter(isAgentId);
  const job = jobIn(unique);
  if (people.length === 0 && owned.length === 0)
    return { accounts: new Map(job), agents: new Map() };
  const [a, g] = await batch(r, [accountsIn(people), agentsIn(owned)] as const);
  return {
    accounts: new Map([
      ...job,
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
  };
}

/** The built-in bots `ids` names (a CI job's token, githost's own checks, a repository's mods): they have no row to read. */
const jobIn = (ids: readonly number[]): [number, NamedAccount][] =>
  BUILTIN_BOTS.filter((b) => ids.includes(b.id)).map((b) => [b.id, b]);

/**
 * namedByIds, and ready repositories by id (at most MAX_LOOKUP) with their owners' names, in the same
 * one batch: what a webhook's body names, a pull request from a fork included.
 */
export async function namedByIdsWithRepos(
  r: Reads,
  ids: readonly number[],
  repoIds: readonly number[],
): Promise<Named & { readonly repos: Map<number, DirectoryRepo> }> {
  const unique = [...new Set(ids)];
  if (unique.length > MAX_NAMED) throw new TooMany(unique.length);
  const [a, g, found] = await batch(r, [
    accountsIn(unique.filter((id) => !isAgentId(id) && !isBuiltinBot(id))),
    agentsIn(unique.filter(isAgentId)),
    reposByIdsQuery([...new Set(repoIds)]),
  ] as const);
  return {
    accounts: new Map([
      ...jobIn(unique),
      ...a.map((x): [number, NamedAccount] => [x.id, account(x)]),
    ]),
    agents: new Map(g.map((x) => [x.id, agent(x)])),
    repos: new Map(found.map((x) => [x.id, repo(x)])),
  };
}

/**
 * The furthest standIns climbs: past the longest chain a seal carries, as each step leaves a retired
 * or revoked agent behind.
 */
const MAX_CLIMB = 64;

/** Who made the agent `g`, an agent or a person; null when the directory doesn't say. */
const MAKER =
  // Before the directory kept makers, a person's agent was its owner's; an organization made none.
  "COALESCE(g.maker_id, (SELECT o.id FROM accounts o WHERE o.id = g.owner_id AND o.type = 'User'))";

/**
 * Of `pairs` ([agent, root]), those whose root is the agent itself or an agent above it, by who made
 * each (MAKER), up to MAX_CLIMB: where a role an agent of `root`'s tree gave is its own tree's, so the
 * agent counts as its maker in a required review (access.giver_root). A restored grant's giver is
 * taken only so: any other would make the agent count as someone it isn't. One query.
 */
export function inOwnTreeQuery(
  pairs: readonly (readonly [number, number])[],
): Query<{ agent: number; root: number }[]> {
  return {
    sql:
      "WITH RECURSIVE p (agent, root) AS (SELECT value ->> 0, value ->> 1 FROM json_each(?1)), " +
      "up (agent, root, at, depth) AS (SELECT agent, root, agent, 0 FROM p " +
      "UNION ALL SELECT up.agent, up.root, " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < " +
      String(MAX_CLIMB) +
      ") SELECT DISTINCT agent, root FROM up WHERE at = root",
    params: [JSON.stringify(pairs)],
  };
}

/** Who stands in for a retired agent: an agent (`login` is `owner/name`) or a person. */
export interface StandIn {
  readonly id: number;
  readonly login: string;
}

/**
 * Who stands in for each of `ids` that's a retired agent: its nearest ancestor that's neither
 * retired nor revoked, up through who made it, to the person its chain starts from. A live agent, a
 * person, and an agent no one stands in for are left out. One query, however long the chains. It
 * says who made an agent, so its answer is for the host's own use, or for someone who may see that.
 */
export async function standIns(
  r: Reads,
  ids: readonly number[],
): Promise<Map<number, StandIn>> {
  const owned = [...new Set(ids)].filter(isAgentId);
  if (owned.length === 0) return new Map();
  const rows = await query<{ id: number; heir: number; login: string }>(r, {
    sql:
      "WITH RECURSIVE up (id, at, depth) AS (" +
      "SELECT g.id, " +
      MAKER +
      ", 1 FROM agents g WHERE g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NOT NULL " +
      "UNION ALL SELECT up.id, " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at " +
      "WHERE (g.retired_at IS NOT NULL OR g.revoked = 1) AND up.depth < ?2) " +
      "SELECT up.id, up.at AS heir, COALESCE((SELECT a.login FROM accounts a WHERE a.id = up.at), " +
      "(SELECT o.login || '/' || g.name FROM agents g JOIN accounts o ON o.id = g.owner_id WHERE g.id = up.at)) AS login " +
      "FROM up WHERE " +
      "EXISTS (SELECT 1 FROM agents g WHERE g.id = up.at AND g.retired_at IS NULL AND g.revoked = 0) OR " +
      "EXISTS (SELECT 1 FROM accounts a WHERE a.id = up.at AND a.type = 'User' AND a.retired_at IS NULL AND a.revoked = 0)",
    params: [JSON.stringify(capped(owned)), MAX_CLIMB],
  });
  return new Map(rows.map((x) => [x.id, { id: x.heir, login: x.login }]));
}

/** Who sent a message (messageSender): `chain` is only the person an agent's chain starts from. */
export interface MessageSender {
  readonly kind: "user" | "agent";
  readonly id: number;
  readonly login: string;
  readonly owner: number | null;
  readonly chain: readonly number[];
}

/**
 * Where a message's sender stands now, for asking again whom it may reach: its login, its owner, and
 * the person its chain starts from, whoever in between has been retired or revoked. Null for an
 * organization, or no such account. One query.
 */
export async function messageSender(
  r: Reads,
  id: number,
): Promise<MessageSender | null> {
  if (!isAgentId(id)) {
    const [person] = await query<{ login: string }>(r, {
      sql: "SELECT login FROM accounts WHERE id = ? AND type = 'User'",
      params: [id],
    });
    return person === undefined
      ? null
      : { kind: "user", id, login: person.login, owner: null, chain: [] };
  }
  const [row] = await query<{
    login: string;
    owner: number;
    top: number | null;
  }>(r, {
    sql:
      "WITH RECURSIVE up (at, depth) AS (SELECT " +
      MAKER +
      ", 1 FROM agents g WHERE g.id = ?1 UNION ALL SELECT " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?2) " +
      "SELECT o.login || '/' || g.name AS login, g.owner_id AS owner, " +
      "(SELECT up.at FROM up JOIN accounts a ON a.id = up.at AND a.type = 'User') AS top " +
      "FROM agents g JOIN accounts o ON o.id = g.owner_id WHERE g.id = ?1",
    params: [id, MAX_CLIMB],
  });
  return row === undefined
    ? null
    : {
        kind: "agent",
        id,
        login: row.login,
        owner: row.owner,
        chain: row.top === null ? [] : [row.top],
      };
}

/**
 * Whether `recipient` answers for the live agent `agent`: its owner, or someone up its chain through
 * who made it (a supervisor, or the person it starts from), as the directory says now. False for a
 * retired or revoked agent, or anyone else. One query, however long the chain. For an agent whose
 * other acts are refused (inbox-held.ts): whom it may still ask to be unstuck.
 */
export async function answersFor(
  r: Reads,
  agent: number,
  recipient: number,
): Promise<boolean> {
  if (!isAgentId(agent)) return false;
  const live = "g.id = ?1 AND g.retired_at IS NULL AND g.revoked = 0";
  const [row] = await query<{ above: number }>(r, {
    sql:
      "WITH RECURSIVE up (at, depth) AS (SELECT " +
      MAKER +
      ", 1 FROM agents g WHERE " +
      live +
      " UNION ALL SELECT " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3) " +
      "SELECT (EXISTS (SELECT 1 FROM agents g WHERE " +
      live +
      " AND g.owner_id = ?2) OR EXISTS (SELECT 1 FROM up WHERE up.at = ?2)) AS above",
    params: [agent, recipient, MAX_CLIMB],
  });
  return row !== undefined && row.above !== 0;
}

/** The most senders `answeringToQuery` takes: a delivery's lines, with room. */
export const MAX_ANSWERING = 100;

/**
 * Of the agents `agents`, those that answer to the person `person` now: live, and owned by them or
 * with them up the chain through who made each, as `answersFor` reads one. For a person's own
 * session, where only their agents' words go (githost#287). One query, however many or however
 * long the chains; ids past MAX_ANSWERING, and anything not an agent, are left out. Read on the
 * primary by its caller, so a move just answered is seen.
 */
export function answeringToQuery(
  person: number,
  agents: readonly number[],
): Query<{ id: number }[]> {
  const ids = [...new Set(agents.filter(isAgentId))].slice(0, MAX_ANSWERING);
  const live =
    "g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NULL AND g.revoked = 0";
  return {
    sql:
      "WITH RECURSIVE up (start, at, depth) AS (SELECT g.id, " +
      MAKER +
      ", 1 FROM agents g WHERE " +
      live +
      " UNION ALL SELECT up.start, " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3) " +
      "SELECT g.id FROM agents g WHERE " +
      live +
      " AND g.owner_id = ?2 UNION SELECT up.start AS id FROM up WHERE up.at = ?2",
    params: [JSON.stringify(ids), person, MAX_CLIMB],
  };
}

/** A person who answers for an agent, as `peopleAbove` finds them. */
export interface PersonAbove {
  readonly id: number;
  readonly login: string;
}

/**
 * The people who answer for the live agent `agent`, as the directory says now: those up its chain through who made
 * it, nearest first, then its owner when that's a person; none revoked or retired, at most `max`. Empty for a retired
 * or revoked agent. One query, however long the chain. For an agent's ask that a person must answer (repo's key
 * asks): read here rather than from a seal's chain, which keeps whoever stood there when it was minted.
 */
export function peopleAboveQuery(
  agent: number,
  max: number,
): Query<PersonAbove[]> {
  const live = "g.id = ?1 AND g.retired_at IS NULL AND g.revoked = 0";
  return {
    sql:
      "WITH RECURSIVE up (at, depth) AS (SELECT " +
      MAKER +
      ", 1 FROM agents g WHERE " +
      live +
      " UNION ALL SELECT " +
      MAKER +
      ", up.depth + 1 FROM up JOIN agents g ON g.id = up.at WHERE up.depth < ?3), " +
      "near (at, depth) AS (SELECT at, depth FROM up UNION ALL " +
      "SELECT g.owner_id, ?3 + 1 FROM agents g WHERE " +
      live +
      ") " +
      "SELECT a.id, a.login FROM near JOIN accounts a ON a.id = near.at " +
      "WHERE a.type = 'User' AND a.revoked = 0 AND a.retired_at IS NULL " +
      "GROUP BY a.id ORDER BY MIN(near.depth) LIMIT ?2",
    params: [isAgentId(agent) ? agent : -1, Math.max(0, max), MAX_CLIMB],
  };
}

/** peopleAboveQuery, read. */
export async function peopleAbove(
  r: Reads,
  agent: number,
  max: number,
): Promise<readonly PersonAbove[]> {
  const rows = await query(r, peopleAboveQuery(agent, max));
  return rows.map((row) => ({ id: row.id, login: row.login }));
}

/**
 * Owned agents by `owner/name` login, any case: one query, for display (a mention's link). The
 * owner goes by its login or an old one; an agent's current name only. Retired agents are left
 * out, unless they're asked for too: what's addressed to one goes to who stands in for it, which
 * its Inbox settles. Resolving a name for anything but display goes to the owner's object, which is
 * the authority.
 */
export function agentsByLoginsQuery(
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Query<(AgentRow & { asked: string })[]> {
  const pairs = capped(logins).flatMap((l) => {
    const slash = l.indexOf("/");
    return slash > 0 && slash === l.lastIndexOf("/")
      ? [[l.slice(0, slash).toLowerCase(), l.slice(slash + 1).toLowerCase()]]
      : [];
  });
  return {
    sql:
      "SELECT g.id, g.owner_id, a.login AS owner, a.type AS owner_type, g.name, g.retired_at, g.revoked, g.created_at, g.placeholder, " +
      "p.value ->> 0 || '/' || (p.value ->> 1) AS asked " +
      "FROM json_each(?) p " +
      "JOIN accounts a ON a.id = coalesce(" +
      "(SELECT id FROM accounts WHERE login_lc = p.value ->> 0), " +
      "(SELECT account_id FROM owner_redirects WHERE login_lc = p.value ->> 0)) " +
      "JOIN agents g ON g.owner_id = a.id AND g.name_lc = p.value ->> 1" +
      (which === "live" ? " AND g.retired_at IS NULL" : ""),
    params: [JSON.stringify(pairs)],
  };
}

/** Owned agents by `owner/name` login, keyed by the login as asked, lowercased: one query. */
export async function agentsByLogins(
  r: Reads,
  logins: readonly string[],
  which: "live" | "retired-too" = "live",
): Promise<Map<string, DirectoryAgent>> {
  if (logins.length === 0) return new Map();
  const rows = await query(r, agentsByLoginsQuery([...new Set(logins)], which));
  return new Map(rows.map((x) => [x.asked, agent(x)]));
}

/** The most ids an assignable read filters: a repository's collaborators, as its object lists them. */
export const MAX_ASSIGNABLE_IDS = 500;
/** The most rows one assignable read answers. */
export const MAX_ASSIGNABLE = 100;

/** Someone who can be assigned: a person, an organization or an owned agent (a Bot). */
export interface Assignable {
  readonly id: number;
  /** An account's login, or an owned agent's `owner/name`. */
  readonly login: string;
  readonly type: AccountType | "Bot";
}

interface AssignableRow {
  id: number;
  login: string;
  type: AccountType | "Bot";
}

/**
 * Of `ids` (a repository's collaborators, which its object decides), the live ones whose login
 * starts with `prefix` in any case, ordered by login: one query. An owned agent matches by its
 * owner's login, its own name or the whole `owner/name`. Retired and revoked accounts and retired
 * agents, and revoked ones, are left out: an assignment names someone who can act.
 */
export function assignableQuery(
  ids: readonly number[],
  prefix = "",
  limit = MAX_ASSIGNABLE,
): Query<AssignableRow[]> {
  if (ids.length > MAX_ASSIGNABLE_IDS)
    throw new RangeError(
      "at most " +
        String(MAX_ASSIGNABLE_IDS) +
        " ids (asked " +
        String(ids.length) +
        ")",
    );
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ASSIGNABLE)
    throw new RangeError("limit is 1 to " + String(MAX_ASSIGNABLE));
  // ?2 is the lower-cased prefix; substr compares it literally (LIKE would read % and _ in it).
  const starts = (col: string): string =>
    "substr(" + col + ", 1, length(?2)) = ?2";
  return {
    sql:
      "SELECT id, login, type FROM (" +
      "SELECT a.id, a.login, a.type, a.login_lc AS k FROM accounts a " +
      "WHERE a.id IN (SELECT value FROM json_each(?1)) AND a.retired_at IS NULL AND a.revoked = 0 " +
      "AND " +
      starts("a.login_lc") +
      " UNION ALL " +
      "SELECT g.id, a.login || '/' || g.name, 'Bot', a.login_lc || '/' || g.name_lc " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.id IN (SELECT value FROM json_each(?1)) AND g.retired_at IS NULL AND g.revoked = 0 " +
      "AND (" +
      starts("a.login_lc || '/' || g.name_lc") +
      " OR " +
      starts("g.name_lc") +
      ")) ORDER BY k, id LIMIT ?3",
    params: [JSON.stringify([...new Set(ids)]), prefix.toLowerCase(), limit],
  };
}

export async function assignable(
  r: Reads,
  ids: readonly number[],
  prefix = "",
  limit = MAX_ASSIGNABLE,
): Promise<Assignable[]> {
  if (ids.length === 0) return [];
  const rows = await query(r, assignableQuery(ids, prefix, limit));
  return rows.map((x) => ({ id: x.id, login: x.login, type: x.type }));
}

/** A write's names: its repository, and the people and owned agents it names, by login as asked. */
export interface WriteNames {
  readonly repo: DirectoryRepo | undefined;
  /** People and organizations, keyed by the login asked, lowercased. */
  readonly accounts: Map<string, DirectoryAccount>;
  /** Owned agents (`owner/name`), keyed by the login asked, lowercased. */
  readonly agents: Map<string, DirectoryAgent>;
  /** Retired ones, apart: a mention of one reaches who stands in for it; nothing else names one. */
  readonly retired: Map<string, DirectoryAgent>;
}

/**
 * `owner/name` and the logins a write names (assignees, @mentions): one batch, one subrequest,
 * at most MAX_LOOKUP logins (more are refused, as every lookup here). What a front calls before a
 * write to the repository's object, which takes account ids. The object decides who may be named.
 */
export async function repoAndLogins(
  r: Reads,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<WriteNames> {
  const { repos, ...people } = await reposAndLogins(
    r,
    [{ owner, name }],
    logins,
  );
  return { repo: repos[0], ...people };
}

/** repoAndLogins for several repositories (≤ MAX_LOOKUP): each in `names`' order, undefined where none is found. */
export async function reposAndLogins(
  r: Reads,
  names: readonly { readonly owner: string; readonly name: string }[],
  logins: readonly string[],
): Promise<
  Omit<WriteNames, "repo"> & {
    readonly repos: readonly (DirectoryRepo | undefined)[];
  }
> {
  if (names.length > MAX_LOOKUP) throw new TooMany(names.length);
  const unique = [...new Set(logins)];
  const [people, owned, ...found] = await batch(r, [
    accountsByLoginsQuery(unique),
    agentsByLoginsQuery(unique, "retired-too"),
    ...names.map((n) => repoByNameQuery(n.owner, n.name)),
  ] as const);
  const named = (retired: boolean): Map<string, DirectoryAgent> =>
    new Map(
      owned
        .filter((x) => (x.retired_at !== null) === retired)
        .map((x) => [x.asked, agent(x)]),
    );
  return {
    repos: found.map(([row]) => (row === undefined ? undefined : repo(row))),
    accounts: new Map(people.map((x) => [x.asked, account(x)])),
    agents: named(false),
    retired: named(true),
  };
}

/** The most repositories one page of the instance's list holds (an administrator's, for backups). */
export const INSTANCE_REPOS_PAGE = 500;

/** A ready repository in the instance's list: its `owner/name` and id. */
export interface InstanceRepo {
  readonly fullName: string;
  readonly id: number;
  readonly createdAt: number;
}

/**
 * Every ready repository on the instance, by id after `afterId` (exclusive), at most
 * INSTANCE_REPOS_PAGE: an administrator's list (scripts/backup.ts pages it). By id, the primary
 * key, so a page is an index range whatever the instance's size; on the primary, so a backup misses
 * nothing just made. One subrequest. `next` is the id the next page starts after, if there is one.
 */
export async function instanceRepos(
  r: Reads,
  afterId: number,
  limit: number,
): Promise<{ items: InstanceRepo[]; next: number | undefined }> {
  const n = Math.max(1, Math.min(limit, INSTANCE_REPOS_PAGE));
  const page_: Query<
    { id: number; owner: string; name: string; created_at: number }[]
  > = {
    sql:
      "SELECT r.id AS id, a.login AS owner, r.name AS name, r.created_at AS created_at " +
      "FROM repos r JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.id > ? AND r.state = 'ready' ORDER BY r.id LIMIT ?",
    params: [afterId, n + 1],
  };
  const [rows] = await primary(r, [page_]);
  const page = rows.slice(0, n);
  return {
    items: page.map((x) => ({
      fullName: x.owner + "/" + x.name,
      id: x.id,
      createdAt: x.created_at,
    })),
    next: rows.length > n ? page.at(-1)?.id : undefined,
  };
}

/** The most accounts one exportAccounts page holds. */
export const EXPORT_PAGE = 500;

interface ExportRow {
  id: number;
  login: string;
  login_lc: string;
  type: AccountType | "Bot";
  created_at: number;
  creator_id: number | null;
  revoked: number;
  retired_at: number | null;
  login_v: number;
}

/** An account as the accounts export lists it: a person, an organization, or an owned agent. */
export interface ExportedAccount extends Omit<DirectoryAccount, "type"> {
  /** "Bot" for an owned agent, whose login is "owner/name". */
  readonly type: AccountType | "Bot";
}

/**
 * Accounts and live owned agents by login_lc after `after` (exclusive), at most `limit`. An agent is
 * "owner/name" from the `agents` table, since `accounts` holds none: without them a backup lost
 * every agent, and with it every agent's grant and every repository's record of what agents did
 * (sh-sysdog's drill, githost/program#366). A retired agent isn't listed: nothing can recreate it,
 * and GET /api/admin/accounts/:name doesn't serve it. Nor is one whose owner is retired.
 */
function exportQuery(after: string, limit: number): Query<ExportRow[]> {
  return {
    sql:
      "SELECT id, login, login_lc, type, created_at, creator_id, revoked, retired_at, login_v FROM (" +
      "SELECT id, login, login_lc, type, created_at, creator_id, revoked, retired_at, login_v " +
      "FROM accounts WHERE login_lc > ?1" +
      " UNION ALL " +
      "SELECT g.id, a.login || '/' || g.name, a.login_lc || '/' || g.name_lc, 'Bot', " +
      "COALESCE(g.created_at, 0), g.maker_id, g.revoked, NULL, 0 " +
      "FROM agents g JOIN accounts a ON a.id = g.owner_id " +
      "WHERE g.retired_at IS NULL AND a.retired_at IS NULL AND a.login_lc || '/' || g.name_lc > ?1" +
      ") ORDER BY login_lc, id LIMIT ?2",
    params: [after.toLowerCase(), limit],
  };
}

/**
 * Every account, and every live owned agent, by login_lc after `after` (exclusive), at most
 * EXPORT_PAGE, for the accounts export (docs/selfhost/backup.md): on the primary, so the export
 * misses nothing a write just made. One subrequest. `next` is the key the next page starts after,
 * if there is one.
 */
export async function exportAccounts(
  r: Reads,
  after = "",
  limit = EXPORT_PAGE,
): Promise<{ items: ExportedAccount[]; next: string | undefined }> {
  const n = Math.max(1, Math.min(limit, EXPORT_PAGE));
  const [rows] = await primary(r, [exportQuery(after, n + 1)]);
  const page = rows.slice(0, n);
  return {
    items: page.map((x) => ({
      id: x.id,
      login: x.login,
      type: x.type,
      createdAt: x.created_at,
      creatorId: x.creator_id ?? undefined,
      revoked: x.revoked === 1,
      retiredAt: x.retired_at ?? undefined,
      loginV: x.login_v,
    })),
    next: rows.length > n ? page.at(-1)?.login_lc : undefined,
  };
}

/**
 * An owned agent's owner and makers, creator first (as auth's tree has its chain), from the display
 * index's `maker_id` (derived, never authority): for its creator path where nothing better is to hand
 * (@githost/lib/creator-path). Undefined when the agent isn't here, or when a maker above it isn't
 * known (copied before `maker_id`, or deeper than `depth` agents). One query.
 */
export async function agentLineage(
  r: Reads,
  id: number,
  depth: number,
): Promise<{ readonly ownerId: number; readonly chain: number[] } | undefined> {
  if (!isAgentId(id)) return undefined;
  const rows = await query<{
    id: number;
    owner_id: number;
    maker_id: number | null;
  }>(r, {
    sql:
      "WITH RECURSIVE up(id, owner_id, maker_id, d) AS (" +
      "SELECT id, owner_id, maker_id, 0 FROM agents WHERE id = ? " +
      "UNION ALL SELECT a.id, a.owner_id, a.maker_id, up.d + 1 FROM agents a " +
      "JOIN up ON a.id = up.maker_id WHERE up.d < ?) " +
      "SELECT id, owner_id, maker_id FROM up ORDER BY d",
    params: [id, depth],
  });
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return undefined;
  // Complete only where it ends at a person (or the owner): a null or an agent past the end is a gap.
  if (last.maker_id === null || isAgentId(last.maker_id)) return undefined;
  const chain = rows.map((x) => x.maker_id ?? 0);
  return { ownerId: first.owner_id, chain };
}
