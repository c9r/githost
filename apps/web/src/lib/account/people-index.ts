// /agents, "Users and agents": who works in the viewer's repositories, or an org's. The agents
// are the owner's own (auth's listAgents, with each one's session and budget), then the agents of
// other owners granted its repositories; the users are everyone the owner's Tenant holds (its
// Users list: an org's members, the person and its agents, everyone with a grant), each with the
// role it has on every repository and the repositories a grant gives more on, and the site
// administrators among them. The owner's agents page by name; the Users list, by login.
//
// Bounds, in subrequests: auth agents 1, the Tenant's Users 1, the directory 1 (names, the site
// administrators in the page's logins, and the repositories, in one batch).
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import {
  accountsByIdsQuery,
  agentsByIdsQuery,
  batch,
  isAgentId,
  namedByIds,
  reposByIdsQuery,
  siteAdminsBetweenQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Principal } from "../api";
import { gap } from "../gaps";
import type { Compact } from "../sessions";
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";

/** A compact session as a row shows it: `exhausted` when its budget is spent. */
export type ShownCompact = Omit<Compact, "state"> & {
  readonly state: Compact["state"] | "exhausted";
};

/** How many of each list a page shows. */
export const INDEX_PAGE = 50;

/** A Tenant Users cursor, as a paging key: `<accountId>.<login lowered>`, never a comma. */
export const userKey = (k: string): boolean =>
  /^\d{1,16}\.[^,\s]{1,200}$/.test(k);

/** One list's page: its rows, the next page's key (null: the last), and how many in all. */
export interface IndexList {
  readonly rows: readonly Principal[];
  readonly next: string | null;
  /** Exact where the source counts (auth's agents); null where it doesn't (the Users list). */
  readonly total: number | null;
}

export interface PeopleIndex {
  /** The owner's own agents; null when the viewer may not list them. */
  readonly agents: IndexList | null;
  /** Other owners' agents granted the owner's repositories, from this page of the Users list. */
  readonly others: readonly Principal[];
  /** Null: the viewer may not list them (they aren't inside the owner's Tenant). */
  readonly users: IndexList | null;
  /** Each agent's session, as its row shows it: out of budget while it has one live reads so. */
  readonly sessions: ReadonlyMap<string, ShownCompact>;
  /** Each other owner's agent's owner, by its login ("builder-7 for rhea"). */
  readonly ownerOf: ReadonlyMap<string, string>;
}

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const tenantAccess = async (
  s: Services,
  on: string | null,
): Promise<Tenant.DomainAccess> => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

/**
 * Whose people the viewer's /agents shows: their own, or an agent's person's, as main showed an
 * agent its owner's. Null for a stranger. One directory read.
 */
export async function viewerOwner(s: Services): Promise<AgentsOwner | null> {
  const id = s.viewerId;
  if (id === null) return null;
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), [id]);
  if (isAgentId(id)) {
    const a = named.agents.get(id);
    return a === undefined ? null : { id: a.ownerId, login: a.owner };
  }
  const a = named.accounts.get(id);
  return a === undefined ? null : { id, login: a.login };
}

/** `p`, or null for a refusal to read it (403, 404). */
const unlessRefused = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  });

/** An agent's compact session as the row shows it. */
function compactOf(a: Agents.Listed): ShownCompact {
  const c = a.session;
  const out =
    a.budget !== null &&
    a.budget.exhaustedAt !== null &&
    c.state !== "none" &&
    c.state !== "stopping";
  return {
    // An ended session is no live one: the row shows none.
    state: out ? "exhausted" : c.state === "ended" ? "none" : c.state,
    since: c.since,
    session: c.session,
  };
}

/** The Users list after `after`: a cursor the Tenant refuses (400) reads from the start. */
async function usersFrom(
  t: Tenant.DomainAccess,
  owner: AgentsOwner,
  after: string | null,
): Promise<Tenant.Reach.UsersAnswer | null> {
  const read = (from: string | null) =>
    unlessRefused(
      Tenant.users(
        t,
        { tenantId: owner.id },
        { after: from, limit: INDEX_PAGE },
      ),
    );
  try {
    return await read(after);
  } catch (e) {
    if (after !== null && e instanceof HttpError && e.status === 400)
      return read(null);
    throw e;
  }
}

/** A Users cursor's login, lowered: where its page starts or ends. */
const loginOfKey = (k: string): string => k.slice(k.indexOf(".") + 1);

/** A Tenant role as a row says it: what a grant lets one do. */
const verbOf = (r: Tenant.Reach.Role): NonNullable<Principal["every"]> =>
  r === "admin"
    ? "admin"
    : r === "write" || r === "maintain"
      ? "writer"
      : "reader";

/**
 * The owner's agents after `agentsAfter` and the Users list after `usersAfter`, each a page of
 * INDEX_PAGE.
 */
export async function peopleIndex(
  s: Services,
  owner: AgentsOwner,
  agentsAfter: string | null,
  usersAfter: string | null,
): Promise<PeopleIndex> {
  const [agents, users] = await s.withSeal(async (on) => {
    s.budget.spend("auth agents");
    s.budget.spend("tenant users");
    const t = await tenantAccess(s, on);
    return Promise.all([
      unlessRefused(
        AgentsClient.listAgents(
          await accountAccess(s, on),
          { accountId: owner.id },
          { after: agentsAfter, limit: INDEX_PAGE, creator: null },
        ),
      ),
      usersFrom(t, owner, usersAfter),
    ]);
  });
  // Its person, and its own agents where auth lists them, are rows elsewhere: not Users here.
  const rows = (users?.users ?? []).filter(
    (u) =>
      u.standing !== "person" && !(u.standing === "agent" && agents !== null),
  );
  const ids = rows.map((u) => u.accountId);
  // The site administrators whose logins fall in this page's range, beside its rows.
  const from = usersAfter === null ? "" : loginOfKey(usersAfter);
  const through =
    users?.next === null || users === null ? null : loginOfKey(users.next);
  s.budget.spend("directory names, administrators and repositories");
  const [accountRows, agentRows, adminRows, repoRows] = await batch(
    await s.directory(),
    [
      accountsByIdsQuery(ids.filter((id) => !isAgentId(id))),
      agentsByIdsQuery(ids.filter(isAgentId)),
      siteAdminsBetweenQuery(from, through, INDEX_PAGE),
      reposByIdsQuery([
        ...new Set(rows.flatMap((u) => u.repos.map((r) => r.repoId))),
      ]),
    ] as const,
  );
  const people = new Map(accountRows.map((a) => [a.id, a]));
  const others = new Map(agentRows.map((a) => [a.id, a]));
  const repoName = new Map(repoRows.map((r) => [r.id, `${r.owner}/${r.name}`]));
  const admins = new Set(adminRows.map((a) => a.id));
  const sessions = new Map<string, ShownCompact>();
  // Revoked last, as main sorted them: within the page, since auth pages by name.
  const listed = [...(agents?.agents ?? [])].sort(
    (a, b) => Number(a.key.revoked) - Number(b.key.revoked),
  );
  const ownRows = listed.map((a): Principal => {
    sessions.set(a.key.login, compactOf(a));
    return {
      name: a.key.login,
      kind: "agent",
      createdAt: a.createdAt,
      revoked: a.key.revoked,
      // Which repositories it writes and reads waits on its grants across Tenants.
      ...gap("agent-repos", {}),
    };
  });
  const ownerOf = new Map<string, string>();
  const otherRows: Principal[] = [];
  const userRows: Principal[] = [];
  for (const u of rows) {
    const repos = u.repos.flatMap((r) => {
      const name = repoName.get(r.repoId);
      return name === undefined ? [] : [{ name, role: verbOf(r.role) }];
    });
    const shared = {
      repos,
      reposMore: u.more,
      ...(u.all === null ? {} : { every: verbOf(u.all) }),
    };
    if (isAgentId(u.accountId)) {
      const a = others.get(u.accountId);
      if (a === undefined) continue;
      const login = `${a.owner}/${a.name}`;
      ownerOf.set(login, a.owner);
      otherRows.push({
        name: login,
        kind: "agent",
        createdAt: null,
        ...shared,
      });
      continue;
    }
    const a = people.get(u.accountId);
    if (a !== undefined)
      userRows.push({
        name: a.login,
        kind: "user",
        createdAt: a.created_at,
        ...shared,
        ...(admins.has(a.id) ? { admin: true } : {}),
      });
  }
  // A site administrator the list doesn't hold still reads and changes every repository here.
  const held = new Set((users?.users ?? []).map((u) => u.accountId));
  for (const a of adminRows)
    if (!held.has(a.id))
      userRows.push({
        name: a.login,
        kind: "user",
        createdAt: a.created_at,
        admin: true,
      });
  userRows.sort((x, y) =>
    x.name.toLowerCase() < y.name.toLowerCase() ? -1 : 1,
  );
  return {
    agents:
      agents === null
        ? null
        : { rows: ownRows, next: agents.next, total: agents.total },
    others: otherRows,
    users:
      users === null ? null : { rows: userRows, next: users.next, total: null },
    sessions,
    ownerOf,
  };
}
