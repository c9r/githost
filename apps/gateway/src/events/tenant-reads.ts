// Reads of a tenant's index (program reads.md "Tenants: complete isolation"): every cross-repository
// view is one Tenant DO call, the caller's home (their own tenant, with what other tenants feed it)
// or the tenant a repository or owner belongs to. Which tenant is the directory's business: a
// caller's home comes with its credential (a person's account id, a Bot's owner's), an owner's from
// the accounts D1 (one query through the request's session) unless the caller already has its id.

import { type Env, tenantStub } from "../env";
import { query } from "../d1";
import { tenantsOfLogins } from "../registry-client";
import type { PrincipalItem } from "../directory/directory";
import type { Subject } from "../auth/can";
import { ACCEPTANCE_TENANT, CursorGone } from "../tenant";
import type { EventQuery, OutEvent, Reader } from "./feed";

export { CursorGone };

/**
 * The tenant a credential's subject lives in: a person's own, a Bot's owner's (undefined if not
 * yet known: the caller asks the directory), and for the built-in administrator (no account) the
 * acceptance org's, which it administers. Anonymous callers have none.
 */
export function homeOf(s: Subject): number | undefined {
  if (s.type === "Anonymous") return undefined;
  if (s.id === null) return ACCEPTANCE_TENANT;
  if (s.type === "Bot") return s.ownerId;
  return s.id;
}

/** The tenant of the account `login` (any case), from the accounts D1, or undefined. One query (none for the built-in org). */
export async function tenantOfLogin(
  env: object,
  login: string,
): Promise<number | undefined> {
  const lc = login.toLowerCase();
  if (lc === "acceptance") return ACCEPTANCE_TENANT;
  const rows = await query<{ tenant: number }>(env, "accounts", {
    sql: "SELECT t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc = ?",
    params: [lc],
  });
  return rows[0]?.tenant;
}

/** A repository handle's tenant: its owner's (`acceptance` for a bare name). */
export const tenantOfRepo = (env: object, handle: string) =>
  tenantOfLogin(
    env,
    handle.includes("/") ? handle.slice(0, handle.indexOf("/")) : "acceptance",
  );

/** An owner's tenant when the caller has its account: a user's or org's own id; a Bot's needs the directory. */
export const tenantOfAccount = (
  env: object,
  a: { id?: number | null | undefined; login: string; type: string },
) =>
  a.type !== "Bot" && typeof a.id === "number"
    ? Promise.resolve(a.id)
    : tenantOfLogin(env, a.login);

/** The reader's home: from the credential, or the directory for a Bot whose owner's id isn't on it. */
export async function homeTenant(
  env: object,
  p: Reader,
): Promise<number | undefined> {
  if (p.home !== undefined) return p.home;
  // An anonymous reader's name is "": no home.
  return p.name !== "" ? tenantOfLogin(env, p.name) : undefined;
}

/** `wait=` asks the tenant at most this many times, whatever the wait (reads.md decision 3). */
export const WAIT_PROBES = 3;

/**
 * The feed of tenant `t` that `p` reads. `wait` (seconds, ≤ 30) long-polls by asking at most
 * WAIT_PROBES times (now, then every min(8, wait/3) s), answering as soon as something matches: a
 * fixed number of subrequests however long the wait. A cursor that isn't this feed's, or is
 * older than its window, throws CursorGone.
 */
export async function events(
  env: Env,
  t: number | undefined,
  p: Reader,
  q: EventQuery,
): Promise<{ events: OutEvent[]; cursor: string }> {
  if (t === undefined) return { events: [], cursor: String(q.after) };
  const stub = tenantStub(env, t);
  const ask = async (qq: EventQuery) => {
    const r = await stub.eventsOrGone(t, p, qq);
    if ("gone" in r) throw new CursorGone(r.gone);
    return r;
  };
  const wait = Math.min(q.wait ?? 0, 30);
  const step = Math.min(8, wait / WAIT_PROBES) * 1000;
  let res = await ask(q);
  for (
    let i = 1;
    i < WAIT_PROBES &&
    q.last === undefined &&
    res.events.length === 0 &&
    step > 0;
    i++
  ) {
    await new Promise((r) => setTimeout(r, step));
    res = await ask({ ...q, after: Number(res.cursor) });
  }
  return res;
}

/**
 * A member (`rid` 0) or collaborator (`rid`, the repository's id) of `owner`'s tenant was just
 * removed, by the event `seq` (the org's `member_removed`, the repository's `member removed`).
 * Everything that reads access from the index sees it now, in this request (program reads.md,
 * "Leaving hides at once"), not when the queue applies the event: the owner's tenant revokes
 * the membership or grant its reads rank by (lists, search, readersOf, which decides whether a
 * fork's pushes still reach the person's pull requests), and their home, when it is another
 * tenant, hides its copies. One directory query (on the primary: the request just wrote), then
 * one or two Tenant DO calls at once.
 */
export async function hideRemoved(
  env: Env,
  login: string,
  owner: string,
  rid: number,
  seq: number,
): Promise<void> {
  const m = await tenantsOfLogins(env.accounts, [login, owner]);
  const home = m?.get(login.toLowerCase());
  const t =
    owner.toLowerCase() === "acceptance"
      ? ACCEPTANCE_TENANT
      : m?.get(owner.toLowerCase());
  if (t === undefined) return;
  await Promise.all([
    tenantStub(env, t).revoke(t, rid, login, seq),
    home !== undefined && home !== t
      ? tenantStub(env, home).hide(home, login, t, rid, Date.now())
      : null,
  ]);
}

type PrincipalRow = {
  name: string;
  kind: string;
  created_at: number;
  admin: number;
  revoked: number;
};
const PRINCIPAL_COLS = "a.name, a.kind, a.created_at, a.admin, a.revoked";

// Principals by index: name_lc is accounts.login_lc, unique; site administrators have their own
// index (migrations/d1-accounts/0009-lookups.sql). test/d1-plans.test.ts holds each to its plan.
/** A site administrator's page of every principal: (cursor, limit). */
export const PRINCIPALS_ALL = `SELECT ${PRINCIPAL_COLS} FROM agents a WHERE a.name_lc > ? ORDER BY a.name_lc LIMIT ?`;
/** One principal, with its tenant: (login lowercased). */
export const PRINCIPAL_ONE = `SELECT ${PRINCIPAL_COLS}, t.tenant FROM agents a JOIN accounts ac ON ac.login_lc = a.name_lc LEFT JOIN account_tenants t ON t.id = ac.id WHERE a.name_lc = ?`;
/**
 * A tenant's page of principals: those named (json list), and the site administrators past the
 * cursor, through `only` or the page's last name (`bound`) or to the end.
 */
export const principalsShown = (bound: "only" | "through" | "open") =>
  `SELECT ${PRINCIPAL_COLS} FROM agents a WHERE a.name_lc IN (SELECT value FROM json_each(?))
   UNION SELECT ${PRINCIPAL_COLS} FROM agents a WHERE a.admin = 1 AND a.name_lc > ?${bound === "only" ? " AND a.name_lc = ?" : bound === "through" ? " AND a.name_lc <= ?" : ""}`;
/** A site administrator's look at one principal: its repositories, at most this many (then `reposMore`). */
const ONE_PRINCIPAL_REPOS = 100;
const principalItem = (
  a: PrincipalRow,
  repos?: { name: string; role: string }[],
  more = false,
): PrincipalItem => ({
  name: a.name,
  kind: a.kind,
  admin: a.admin !== 0,
  revoked: a.revoked !== 0,
  createdAt: a.created_at,
  ...(repos !== undefined
    ? { repos: repos as NonNullable<PrincipalItem["repos"]> }
    : {}),
  ...(more ? { reposMore: true } : {}),
});

/**
 * `GET /api/agents[?org=]` and `/api/agents/:name` (step 4b): the principals `p` works with, one
 * page by login (lowercased cursor), with the repositories shared with `p` (Tenant.principals).
 * A site administrator's list is the directory's: every principal by name, with how many
 * repositories each reaches (`reposCount`, its home's count: Tenant.sendReach) and no list of them;
 * one principal (`only`) has theirs, from their home. Everyone else's is one tenant's: `p`'s home,
 * or with `org` the org's (null when `p` isn't its member), plus every site administrator.
 * Subrequests: ≤ 2 D1 queries and one Tenant call (≤ 1 query more for a home the credential
 * doesn't carry).
 */
export async function principalsPage(
  env: Env,
  p: Reader,
  after: string,
  limit: number,
  only: string | null = null,
  org: string | null = null,
): Promise<{ items: PrincipalItem[]; next: string | null } | null> {
  const lim = Math.max(1, Math.min(limit, 100));
  const cursor = after.toLowerCase();
  if (p.admin && org === null && only === null) {
    const lim = Math.max(1, Math.min(limit, 500));
    const rows = await query<PrincipalRow>(env, "accounts", {
      sql: PRINCIPALS_ALL,
      params: [cursor, lim],
    });
    // How many repositories each reaches, as its home last counted (a second query, so a D1
    // without account_reach yet lists everyone, without counts).
    const reach = new Map(
      rows.length === 0
        ? []
        : (
            await query<{ login: string; repos: number }>(env, "accounts", {
              sql: "SELECT ac.login_lc AS login, r.repos FROM account_reach r JOIN accounts ac ON ac.id = r.id WHERE ac.login_lc IN (SELECT value FROM json_each(?))",
              params: [JSON.stringify(rows.map((a) => a.name.toLowerCase()))],
            })
          ).map((r) => [r.login, r.repos]),
    );
    const last = rows.at(-1);
    return {
      items: rows.map((a) => ({
        ...principalItem(a),
        reposCount: reach.get(a.name.toLowerCase()),
      })),
      next:
        rows.length === lim && last !== undefined
          ? last.name.toLowerCase()
          : null,
    };
  }
  if (p.admin && org === null && only !== null) {
    const [a] = await query<PrincipalRow & { tenant: number | null }>(
      env,
      "accounts",
      {
        sql: PRINCIPAL_ONE,
        params: [only.toLowerCase()],
      },
    );
    if (a === undefined) return { items: [], next: null };
    const repos =
      a.tenant === null
        ? []
        : await tenantStub(env, a.tenant).repoPage(
            {
              name: a.name,
              admin: false,
              repos: "all",
              grant: "all",
              home: undefined,
            },
            "",
            ONE_PRINCIPAL_REPOS + 1,
          );
    return {
      items: [
        principalItem(
          a,
          repos
            .slice(0, ONE_PRINCIPAL_REPOS)
            .map((r) => ({ name: r.name, role: r.role })),
          repos.length > ONE_PRINCIPAL_REPOS,
        ),
      ],
      next: null,
    };
  }
  const t =
    org !== null ? await tenantOfLogin(env, org) : await homeTenant(env, p);
  if (t === undefined) return org !== null ? null : { items: [], next: null };
  const res = await tenantStub(env, t).principals(p, cursor, lim, only, org);
  if (res === null) return null;
  const byLogin = new Map(res.items.map((x) => [x.login, x]));
  // Site administrators act everywhere, so everyone sees them: those in this page's range.
  const rows = await query<PrincipalRow>(env, "accounts", {
    sql: principalsShown(
      only !== null ? "only" : res.next !== null ? "through" : "open",
    ),
    params: [
      JSON.stringify([...byLogin.keys()]),
      cursor,
      ...(only !== null
        ? [only.toLowerCase()]
        : res.next !== null
          ? [res.next]
          : []),
    ],
  });
  const items = rows
    .map((a) => {
      const x = byLogin.get(a.name.toLowerCase());
      return principalItem(a, x?.repos ?? [], x?.more ?? false);
    })
    .sort((x, y) => (x.name.toLowerCase() < y.name.toLowerCase() ? -1 : 1));
  const lastShown = items[lim - 1];
  if (items.length > lim && lastShown !== undefined)
    return { items: items.slice(0, lim), next: lastShown.name.toLowerCase() };
  return { items, next: res.next };
}
