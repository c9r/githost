// The Registry from a Worker (program reads.md): reads from DB_ACCOUNTS through the request's
// session (src/d1.ts), one query each; writes through the Registry DO, whose answer carries the
// bookmark the response passes on. Only a write's own checks ask the DO (accountsForWrite).

import type { D1Database } from "@cloudflare/workers-types";
import { query, type Query, wrote } from "./d1";
import type * as SignIn from "./signin/signin";
import { settingsFrom } from "./signin/signin-ops";
import { MAX_IDENTITIES } from "./signin/signin-sql";
import { registry } from "./env";
import type { AccountItem, AccountRef, Written } from "./registry";
import type { RepoListItem } from "./events/feed";

/** At most this many logins per lookup (callers page above it). */
export const MAX_LOGINS = 1000;

export function accountsQuery(logins: string[]): Query<AccountRef[]> {
  return {
    // The owner's type by a self-join: always the owner's current row, null once it's renamed or deleted.
    sql: "SELECT a.id, a.login, a.type, a.owner, o.type AS ownerType FROM accounts a LEFT JOIN accounts o ON o.login_lc = lower(a.owner) WHERE a.login_lc IN (SELECT lower(value) FROM json_each(?))",
    params: [JSON.stringify(logins.slice(0, MAX_LOGINS))],
  };
}

/**
 * lookupAccounts, and for each agent its chain's logins (V2: its creator, theirs, …, ≤ 8, nearest
 * first) by a recursive walk over creator_id. Still one D1 query.
 */
export async function lookupAccountsWithChain(
  env: object,
  logins: string[],
): Promise<
  (AccountRef & {
    chain: { id: number; login: string; type: "User" | "Bot" }[];
  })[]
> {
  if (logins.length === 0) return [];
  const rows = await query<AccountRef & { chain: string | null }>(
    env,
    "accounts",
    {
      sql: `WITH RECURSIVE pick AS (SELECT id, login, type, owner, creator_id FROM accounts WHERE login_lc IN (SELECT lower(value) FROM json_each(?))),
            up(start, id, depth) AS (
              SELECT id, creator_id, 1 FROM pick WHERE type = 'Bot' AND creator_id IS NOT NULL
              UNION ALL SELECT up.start, a.creator_id, up.depth + 1 FROM up JOIN accounts a ON a.id = up.id WHERE a.creator_id IS NOT NULL AND up.depth < 8)
          SELECT p.id, p.login, p.type, p.owner, o.type AS ownerType,
                 (SELECT json_group_array(json_object('id', id, 'login', login, 'type', type)) FROM (SELECT a.id, a.login, a.type FROM up JOIN accounts a ON a.id = up.id WHERE up.start = p.id ORDER BY up.depth)) AS chain
            FROM pick p LEFT JOIN accounts o ON o.login_lc = lower(p.owner)`,
      params: [JSON.stringify(logins.slice(0, MAX_LOGINS))],
    },
  );
  return rows.map((r) => ({
    ...r,
    chain:
      r.chain !== null
        ? (JSON.parse(r.chain) as {
            id: number;
            login: string;
            type: "User" | "Bot";
          }[])
        : [],
  }));
}

/** Accounts by login (any case), as created; unknown logins are left out. One D1 query (none for none). */
export async function lookupAccounts(
  env: object,
  logins: string[],
): Promise<AccountRef[]> {
  if (logins.length === 0) return [];
  return query(env, "accounts", accountsQuery(logins));
}

/** The directory page of repositories after a handle, optionally only those named (json list, lowercased): (after, [names], limit). By index (test/d1-plans.test.ts). */
export const directoryReposSql = (named: boolean) =>
  `SELECT r.handle, r.id, r.created_at, f.default_branch, f.pushed_at, f.description FROM repos r LEFT JOIN repo_facts f ON f.id = r.id
          WHERE r.handle > ?${named ? " AND lower(r.handle) IN (SELECT value FROM json_each(?))" : ""} ORDER BY r.handle LIMIT ?`;

/**
 * Every repository, by handle, for an administrator's `GET /api/repos` (the instance backup pages
 * through it): an instance-wide list is the directory's, not any tenant's. What only a tenant
 * holds (refs, open pull requests, the last push's agent) is left empty; each org's list has it.
 * `only`: a token's repositories (lower case), or "all". One D1 query.
 */
export async function directoryRepoPage(
  env: object,
  after: string,
  limit: number,
  only: string[] | "all",
): Promise<RepoListItem[]> {
  const rows = await query<{
    handle: string;
    id: number;
    created_at: number;
    default_branch: string | null;
    pushed_at: number | null;
    description: string | null;
  }>(env, "accounts", {
    sql: directoryReposSql(only !== "all"),
    params: [
      after,
      ...(only !== "all" ? [JSON.stringify(only)] : []),
      Math.min(limit, 1000),
    ],
  });
  return rows.map((r) => ({
    name: r.handle,
    id: r.id,
    role: "admin",
    createdAt: r.created_at,
    defaultBranch: r.default_branch,
    refs: 0,
    updatedAt: r.pushed_at,
    lastPush: null,
    openReviews: 0,
    description: r.description,
  }));
}

/**
 * Accounts by login from the Registry DO itself, for a write that validates an account an earlier
 * request may just have made (a replica can lag it; the client may send no bookmark). Writes are
 * rare and already call a DO; reads never come here. One DO call.
 */
export async function accountsForWrite(
  env: Parameters<typeof registry>[0],
  logins: string[],
): Promise<AccountRef[]> {
  if (logins.length === 0) return [];
  return registry(env).accountsForWrite(logins);
}

/** A Registry write's value; its bookmark goes on the response (src/d1.ts). One DO call. */
export async function registryWrite<T>(
  env: Parameters<typeof registry>[0],
  f: (r: ReturnType<typeof registry>) => Promise<Written<T>>,
): Promise<T> {
  const w = await f(registry(env));
  wrote("accounts", w.bookmark);
  return w.value;
}

/**
 * Every account (people, agents, organizations), by login, a page at a time: the instance's
 * admin listing. Names and flags only; credentials live in Account DOs. One D1 query, at most 500 rows.
 * (The accounts export reads the Registry DO instead: Registry.exportAccounts.)
 */
export async function accountPage(
  env: object,
  after = "",
  limit = 500,
): Promise<AccountItem[]> {
  const rows = await query<{
    name: string;
    id: number;
    type: AccountRef["type"];
    owner: string | null;
    site_admin: number;
    revoked: number;
    created_at: number;
  }>(env, "accounts", {
    sql: "SELECT login AS name, id, type, owner, site_admin, revoked, created_at FROM accounts WHERE login_lc > lower(?) ORDER BY login_lc LIMIT ?",
    params: [after, Math.max(1, Math.min(limit, 500))],
  });
  return rows.map((a) => ({
    name: a.name,
    id: a.id,
    type: a.type,
    owner: a.owner,
    siteAdmin: a.site_admin !== 0,
    revoked: a.revoked !== 0,
    createdAt: a.created_at,
  }));
}

/** A caught error's message (what D1's errors say), or the thrown value as text. */
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** At most this many logins per tenant lookup. */
export const MAX_TENANT_LOGINS = 500;

/**
 * The tenants of accounts by login (lowercased → tenant id), for the consumers that route by
 * tenant (src/events/queue.ts) and the Index's backfill. Read from D1's primary: an account made a
 * moment ago (its first events are in the batch) is there, and these callers are off the request
 * path. Unknown logins are left out. One D1 query (none for none). Null when DB_ACCOUNTS doesn't
 * have the directory's tenants yet (the Registry hasn't migrated it since a deploy).
 */
export async function tenantsOfLogins(
  db: D1Database,
  logins: string[],
): Promise<Map<string, number> | null> {
  const want = [...new Set(logins.map((l) => l.toLowerCase()))].slice(
    0,
    MAX_TENANT_LOGINS,
  );
  if (want.length === 0) return new Map();
  try {
    const rows = await db
      .withSession("first-primary")
      .prepare(
        "SELECT a.login_lc AS login, t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(want))
      .all<{ login: string; tenant: number }>();
    return new Map(rows.results.map((r) => [r.login, r.tenant]));
  } catch (e) {
    // The Registry hasn't made DB_ACCOUNTS's tables yet: nothing is known.
    if (/no such table/i.test(errorText(e))) return null;
    throw e;
  }
}

/**
 * Tenants of `owners` and which of `people` are site administrators, in one D1 batch on the
 * primary (the notify consumer: who may read, decided off the request path). Logins lowercased.
 */
export async function ownersAndAdmins(
  db: D1Database,
  owners: string[],
  people: string[],
  agents: string[] = [],
  mentioned: string[] = [],
  scoped: string[] = [],
): Promise<{
  tenants: Map<string, number>;
  admins: Set<string>;
  agentOwners: Map<string, string>;
  heirs: Map<string, string>;
  /** The agents among `scoped` (`@owner/name` mentions that may be agents rather than teams), by lowercased login. */
  agents: Map<string, string>;
}> {
  const o = [...new Set(owners.map((l) => l.toLowerCase()))].slice(
    0,
    MAX_TENANT_LOGINS,
  );
  const p = [...new Set(people.map((l) => l.toLowerCase()))].slice(
    0,
    MAX_LOGINS,
  );
  const g = [...new Set(agents.map((l) => l.toLowerCase()))].slice(
    0,
    MAX_LOGINS,
  );
  const m = [...new Set(mentioned.map((l) => l.toLowerCase()))].slice(
    0,
    MAX_LOGINS,
  );
  const sc = [
    ...new Set(
      scoped.map((l) => l.toLowerCase()).filter((l) => l.includes("/")),
    ),
  ].slice(0, MAX_LOGINS);
  const none = () => ({
    tenants: new Map<string, number>(),
    admins: new Set<string>(),
    agentOwners: new Map<string, string>(),
    heirs: new Map<string, string>(),
    agents: new Map<string, string>(),
  });
  if (
    o.length === 0 &&
    p.length === 0 &&
    g.length === 0 &&
    m.length === 0 &&
    sc.length === 0
  )
    return none();
  const s = db.withSession("first-primary");
  try {
    const heirsAt = g.length > 0 ? 3 : 2;
    const agentsAt = heirsAt + (m.length > 0 ? 1 : 0);
    const res = await s.batch([
      s
        .prepare(
          "SELECT a.login_lc AS login, t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc IN (SELECT value FROM json_each(?))",
        )
        .bind(JSON.stringify(o)),
      s
        .prepare(
          "SELECT login_lc AS login FROM accounts WHERE site_admin = 1 AND login_lc IN (SELECT value FROM json_each(?))",
        )
        .bind(JSON.stringify(p)),
      // The owners of the agents among `agents` (involvement search: an agent's items reach its
      // owner), in the same batch, only when there are any.
      ...(g.length > 0
        ? [
            s
              .prepare(
                "SELECT login_lc AS login, owner FROM accounts WHERE type = 'Bot' AND owner IS NOT NULL AND login_lc IN (SELECT value FROM json_each(?))",
              )
              .bind(JSON.stringify(g)),
          ]
        : []),
      // V2-3: each mentioned agent that is retired, and its nearest active ancestor (up its
      // creators, ≤ 8: neither retired nor revoked), in the same batch, only when any is mentioned.
      ...(m.length > 0
        ? [
            s
              .prepare(
                `WITH RECURSIVE up(start, id, creator_id, depth, login, retired_at, revoked) AS (
                 SELECT a.login_lc, a.id, a.creator_id, 0, a.login, a.retired_at, a.revoked FROM accounts a
                   WHERE a.type = 'Bot' AND a.retired_at IS NOT NULL AND a.login_lc IN (SELECT value FROM json_each(?))
                 UNION ALL
                 SELECT up.start, p.id, p.creator_id, up.depth + 1, p.login, p.retired_at, p.revoked FROM accounts p JOIN up ON p.id = up.creator_id
                   WHERE up.depth < 8 AND (up.retired_at IS NOT NULL OR up.revoked = 1)
               )
               SELECT start, login FROM up WHERE depth > 0 AND retired_at IS NULL AND revoked = 0 ORDER BY start, depth`,
              )
              .bind(JSON.stringify(m)),
          ]
        : []),
      // `@owner/name` mentions that name an agent (an org's teams and agents share one set of
      // names), in the same batch, only when any is mentioned.
      ...(sc.length > 0
        ? [
            s
              .prepare(
                "SELECT login_lc, login FROM accounts WHERE type = 'Bot' AND login_lc IN (SELECT value FROM json_each(?))",
              )
              .bind(JSON.stringify(sc)),
          ]
        : []),
    ]);
    const [t, a] = res;
    if (t === undefined || a === undefined)
      throw new Error(
        "ownersAndAdmins: the batch answered fewer than its two queries",
      );
    const w = g.length > 0 ? res[2] : undefined;
    const h = m.length > 0 ? res[heirsAt] : undefined;
    const sa = sc.length > 0 ? res[agentsAt] : undefined;
    const heirs = new Map<string, string>();
    for (const r of (h?.results ?? []) as { start: string; login: string }[])
      if (!heirs.has(r.start)) heirs.set(r.start, r.login);
    return {
      tenants: new Map(
        (t.results as { login: string; tenant: number }[]).map((r) => [
          r.login,
          r.tenant,
        ]),
      ),
      admins: new Set((a.results as { login: string }[]).map((r) => r.login)),
      agentOwners: new Map(
        ((w?.results ?? []) as { login: string; owner: string }[]).map((r) => [
          r.login,
          r.owner,
        ]),
      ),
      heirs,
      agents: new Map(
        ((sa?.results ?? []) as { login_lc: string; login: string }[]).map(
          (r) => [r.login_lc, r.login],
        ),
      ),
    };
  } catch (e) {
    if (/no such table/i.test(errorText(e))) return none();
    // D1 without accounts 0007 yet (just after an upgrade): mentions resolve once it has it.
    if (m.length > 0 && /no such column/i.test(errorText(e)))
      return ownersAndAdmins(db, owners, people, agents, [], scoped);
    throw e;
  }
}

/**
 * The instance's sign-in settings (name, join policy, domains, the claim) from D1's copy: one
 * query, no DO, for GET /api/instance (every public front-page view). A setting the copy doesn't
 * have is its default: a new instance's, before the Registry's first write reaches D1 (admission
 * and the claim are decided in the Registry, never from this).
 */
export async function signinSettings(env: object): Promise<SignIn.Settings> {
  const rows = await query<{ key: string; value: string }>(env, "accounts", {
    sql: "SELECT key, value FROM SignInSetting",
    params: [],
  });
  const by = new Map(rows.map((r) => [r.key, r.value]));
  return settingsFrom((k) => {
    const v = by.get(k);
    return v === undefined ? undefined : JSON.parse(v);
  });
}

/** How long a sign-in leaves its identity's lastUsedAt before stamping it again: a day. */
export const LAST_USED_STEP_MS = 86_400_000;

/**
 * A returning sign-in that needs no write: its identity is in D1, used within LAST_USED_STEP_MS,
 * and the provider's email (if it sent one) is the one recorded. The login, or undefined when the
 * Registry must answer (a new identity, a stale stamp, a changed email, or no copy yet). One D1
 * query on the primary, which every Registry write reaches before it returns (each awaits its
 * mirror's flush), so a link or unlink just made is already there.
 */
export async function signinUnchanged(
  db: D1Database,
  ext: Pick<SignIn.External, "provider" | "issuer" | "subject" | "email">,
  now = Date.now(),
): Promise<string | undefined> {
  try {
    const row = await db
      .withSession("first-primary")
      .prepare(
        "SELECT login, email, lastUsedAt FROM SignInIdentity WHERE provider = ? AND issuer = ? AND subject = ?",
      )
      .bind(ext.provider, ext.issuer, ext.subject)
      .first<{
        login: string;
        email: string | null;
        lastUsedAt: number | null;
      }>();
    if (row === null) return undefined;
    if (row.lastUsedAt === null || now - row.lastUsedAt >= LAST_USED_STEP_MS)
      return undefined;
    if (ext.email !== null && ext.email !== row.email) return undefined;
    return row.login;
  } catch (e) {
    // The Registry hasn't made DB_ACCOUNTS's tables yet: the Registry answers.
    if (/no such table/i.test(errorText(e))) return undefined;
    throw e;
  }
}

/** A person's linked identities from D1's copy, oldest first. One D1 query, no DO. */
export async function signinIdentities(
  env: object,
  login: string,
): Promise<SignIn.IdentityVal[]> {
  return query<SignIn.IdentityVal>(env, "accounts", {
    sql: `SELECT provider, issuer, subject, login, email, createdAt, lastUsedAt FROM SignInIdentity WHERE loginLc = ? ORDER BY createdAt LIMIT ${MAX_IDENTITIES}`,
    params: [login.toLowerCase()],
  });
}
