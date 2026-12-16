// /agents, "Users and agents": who works in the viewer's repositories, or an org's. The agents
// are the owner's own (auth's listAgents, with each one's session and budget), then the agents of
// other owners granted its repositories; the users are everyone the owner's Tenant holds (its
// Users list: an org's members, the person and its agents, everyone with a grant), each with the
// role it has on every repository and the repositories a grant gives more on, and the site
// administrators among them. The owner's agents page by name; the Users list, by login.
//
// A site administrator's own /agents lists every agent and every person in the directory instead,
// as main did: agents by owner/name, people by login with how many repositories each owns.
//
// Bounds, in subrequests: auth agents 1, the Tenant's Users 1, then its agents' repositories 1 (the
// Tenant's /feed/agents: those the viewer sees, named, at most 10 each) and the directory 1 (names, the site administrators in the page's logins,
// and the repositories, in one batch); a site administrator's: the directory 1 and auth agents 1
// (their own agents' sessions).
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import {
  accountsByIdsQuery,
  accountsPageQuery,
  agentsByIdsQuery,
  agentsPageQuery,
  batch,
  isAgentId,
  MAX_LOOKUP,
  namedByIds,
  reposByIdsQuery,
  siteAdminsBetweenQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Principal } from "../api";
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
 * agent its owner's. Null for a stranger. No call for a person; one directory read for an agent.
 */
export async function viewerOwner(
  s: Services,
  login: string | undefined,
): Promise<AgentsOwner | null> {
  const id = s.viewerId;
  if (id === null || login === undefined) return null;
  if (!isAgentId(id)) return { id, login };
  s.budget.spend("directory names by id");
  const a = (await namedByIds(await s.directory(), [id])).agents.get(id);
  return a === undefined ? null : { id: a.ownerId, login: a.owner };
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

/**
 * The Users list after `after`, and the cursor it was read from: a cursor the Tenant refuses (400)
 * reads from the start, a second call, counted.
 */
async function usersFrom(
  s: Services,
  t: Tenant.DomainAccess,
  owner: AgentsOwner,
  after: string | null,
): Promise<{ answer: Tenant.Reach.UsersAnswer | null; after: string | null }> {
  const read = (from: string | null) =>
    unlessRefused(
      Tenant.users(
        t,
        { tenantId: owner.id },
        { after: from, limit: INDEX_PAGE },
      ),
    );
  try {
    return { answer: await read(after), after };
  } catch (e) {
    if (after === null || !(e instanceof HttpError) || e.status !== 400)
      throw e;
    s.budget.spend("tenant users, from the start");
    return { answer: await read(null), after: null };
  }
}

/** A Users cursor's login, lowered: where its page starts or ends. */
const loginOfKey = (k: string): string => k.slice(k.indexOf(".") + 1);

/**
 * A Tenant role as a row says it, as main's did: triage reads, maintain writes. A grant the Tenant
 * lists is above the row's role on every repository, so maintain beside "Writes every repository"
 * is a grant that reads the same, and the row leaves it out.
 */
const verbOf = (r: Tenant.Reach.Role): NonNullable<Principal["every"]> =>
  r === "admin"
    ? "admin"
    : r === "write" || r === "maintain"
      ? "writer"
      : "reader";

/** How many repositories one page names: the directory's lookup, one query of the batch. */
const REPOS_NAMED = MAX_LOOKUP;

/**
 * The owner's agents after `agentsAfter` and the Users list after `usersAfter`, each a page of
 * INDEX_PAGE. The Users page is the Tenant's rows and the site administrators in the same range
 * of logins, merged by login and cut at INDEX_PAGE, the next page after the last row shown.
 */
export async function peopleIndex(
  s: Services,
  owner: AgentsOwner,
  agentsAfter: string | null,
  usersAfter: string | null,
  opts: { readonly everyone: boolean } = { everyone: false },
): Promise<PeopleIndex> {
  if (opts.everyone) return everyoneIndex(s, owner, usersAfter, agentsAfter);
  const [agents, read] = await s.withSeal(async (on) => {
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
      usersFrom(s, t, owner, usersAfter),
    ]);
  });
  const users = read.answer;
  // Its own agents, where auth lists them, are its Agents rows already.
  const rows = (users?.users ?? []).filter(
    (u) => !(u.standing === "agent" && agents !== null),
  );
  const ids = rows.map((u) => u.accountId);
  // The repositories one batch names: the first REPOS_NAMED in row order; a row with one past
  // them says "and more".
  const named = new Set<number>();
  for (const u of rows)
    for (const r of u.repos)
      if (named.size < REPOS_NAMED || named.has(r.repoId)) named.add(r.repoId);
  // The site administrators whose logins fall in this page's range, beside its rows: from where
  // the Tenant read, through its next page's start.
  const from = read.after === null ? "" : loginOfKey(read.after);
  const through =
    users === null || users.next === null ? null : loginOfKey(users.next);
  s.budget.spend("directory names, administrators and repositories");
  const [accountRows, agentRows, adminRows, repoRows] = await batch(
    await s.directory(),
    [
      accountsByIdsQuery(ids.filter((id) => !isAgentId(id))),
      agentsByIdsQuery(ids.filter(isAgentId)),
      siteAdminsBetweenQuery(from, through, INDEX_PAGE),
      reposByIdsQuery([...named]),
    ] as const,
  );
  const people = new Map(accountRows.map((a) => [a.id, a]));
  const others = new Map(agentRows.map((a) => [a.id, a]));
  const repoName = new Map(repoRows.map((r) => [r.id, `${r.owner}/${r.name}`]));
  const admins = new Set(adminRows.map((a) => a.id));
  const sessions = new Map<string, ShownCompact>();
  const ownerOf = new Map<string, string>();
  const own = ownAgentRows(
    agents,
    owner,
    sessions,
    ownerOf,
    await agentStats(
      s,
      owner,
      (agents?.agents ?? []).map((a) => a.key.accountId),
    ),
  );
  const otherRows: Principal[] = [];
  /** Users rows by login, lowered, with the key the Tenant pages by. */
  const userRows: { key: string; row: Principal }[] = [];
  for (const u of rows) {
    const every = u.all === null ? undefined : verbOf(u.all);
    const repos = u.repos.flatMap((r) => {
      const name = repoName.get(r.repoId);
      const role = verbOf(r.role);
      return name === undefined || role === every ? [] : [{ name, role }];
    });
    const shared = {
      repos,
      // One the page didn't name (past the batch's, or no longer ready) is more to see.
      reposMore: u.more || u.repos.some((r) => !repoName.has(r.repoId)),
      ...(every === undefined ? {} : { every }),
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
        key: `${String(a.id)}.${a.login.toLowerCase()}`,
        row: {
          name: a.login,
          kind: "user",
          createdAt: a.created_at,
          ...shared,
          ...(admins.has(a.id) ? { admin: true } : {}),
        },
      });
  }
  // A site administrator the list doesn't hold still reads and changes every repository here.
  const held = new Set((users?.users ?? []).map((u) => u.accountId));
  for (const a of adminRows)
    if (!held.has(a.id))
      userRows.push({
        key: `${String(a.id)}.${a.login.toLowerCase()}`,
        row: {
          name: a.login,
          kind: "user",
          createdAt: a.created_at,
          admin: true,
        },
      });
  const byLogin = (x: { key: string; row: Principal }) =>
    x.row.name.toLowerCase();
  userRows.sort((x, y) =>
    byLogin(x) < byLogin(y) ? -1 : byLogin(x) > byLogin(y) ? 1 : 0,
  );
  // Past a page, as main's: cut at INDEX_PAGE, the next page after the last row shown.
  const shown = userRows.slice(0, INDEX_PAGE);
  const last = shown.at(-1);
  const next =
    userRows.length > INDEX_PAGE && last !== undefined
      ? last.key
      : (users?.next ?? null);
  return {
    agents: own,
    others: otherRows,
    users:
      users === null
        ? null
        : {
            rows: shown.map((x) => x.row),
            next,
            total: null,
          },
    sessions,
    ownerOf,
  };
}

/**
 * The repositories each of the owner's agents on the page holds a grant on that the viewer sees,
 * named, from the owner's Tenant (GET /feed/agents: its owners and members); empty where it refuses
 * the viewer. One call.
 */
export async function agentStats(
  s: Services,
  owner: AgentsOwner,
  ids: readonly number[],
): Promise<ReadonlyMap<number, Tenant.Feed.AgentStats>> {
  if (ids.length === 0) return new Map();
  const stats = await s.withSeal(async (on) => {
    s.budget.spend("tenant feed agents");
    return unlessRefused(
      Tenant.feedAgents(await tenantAccess(s, on), { tenantId: owner.id }, ids),
    );
  });
  return new Map((stats?.agents ?? []).map((x) => [x.agentId, x]));
}

/** The owner's own agents, as their rows show them: revoked last, each "for <owner>". */
function ownAgentRows(
  agents: Agents.Page | null,
  owner: AgentsOwner,
  sessions: Map<string, ShownCompact>,
  ownerOf: Map<string, string>,
  stats: ReadonlyMap<number, Tenant.Feed.AgentStats>,
): IndexList | null {
  if (agents === null) return null;
  // Revoked last, as main sorted them: within the page, since auth pages by name.
  const listed = [...agents.agents].sort(
    (a, b) => Number(a.key.revoked) - Number(b.key.revoked),
  );
  const rows = listed.map((a): Principal => {
    sessions.set(a.key.login, compactOf(a));
    ownerOf.set(a.key.login, owner.login);
    const shared = stats.get(a.key.accountId);
    return {
      accountId: a.key.accountId,
      name: a.key.login,
      kind: "agent",
      createdAt: a.createdAt,
      revoked: a.key.revoked,
      // The repositories it works in that the viewer sees, by its role, as main named them.
      ...(shared === undefined
        ? {}
        : {
            repos: shared.shared.map((r) => ({ name: r.name, role: r.role })),
            reposMore: shared.sharedMore,
            // Everywhere, other owners' repositories too, which this Tenant can't name.
            reposCount: shared.repos,
          }),
    };
  });
  return { rows, next: agents.next, total: agents.total };
}

/** A key of the administrators' agents list: `<owner login>/<agent name>`, lowered. */
export const agentKey = (k: string): boolean =>
  /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/.test(k);

/**
 * The administrator's own agents among the rows after `agentsAfter`, for their sessions: auth pages
 * them by name, so a page from the same place holds every one this page of the directory shows.
 */
async function ownFrom(
  s: Services,
  owner: AgentsOwner,
  agentsAfter: string | null,
): Promise<Agents.Page | null> {
  const prefix = `${owner.login.toLowerCase()}/`;
  // Past all of the owner's agents: none of them is on this page.
  if (
    agentsAfter !== null &&
    !agentsAfter.startsWith(prefix) &&
    agentsAfter > prefix
  )
    return null;
  return s.withSeal(async (on) => {
    s.budget.spend("auth agents");
    return unlessRefused(
      AgentsClient.listAgents(
        await accountAccess(s, on),
        { accountId: owner.id },
        {
          after:
            agentsAfter?.startsWith(prefix) === true
              ? agentsAfter.slice(prefix.length)
              : null,
          limit: INDEX_PAGE,
          creator: null,
        },
      ),
    );
  });
}

/**
 * A site administrator's own /agents: every agent in the directory by owner/name after
 * `agentsAfter` (an agentKey), retired ones left out, a revoked one marked (the directory's copy
 * of its owner's list), with how many repositories it reaches as its home last counted (none
 * until it has); and every person by login after `usersAfter`'s, each with how many repositories
 * they own (the directory's count), the administrators marked. Their own agents carry their session's
 * state, as main's did. Bounds: the directory 1, auth's agents 1.
 */
async function everyoneIndex(
  s: Services,
  owner: AgentsOwner,
  usersAfter: string | null,
  agentsAfter: string | null,
): Promise<PeopleIndex> {
  const from = usersAfter === null ? "" : loginOfKey(usersAfter);
  s.budget.spend("directory agents, people and administrators");
  // One more than a page says whether there's another; the administrators among them, by login.
  const [[agentRows, people, adminRows], own] = await Promise.all([
    batch(await s.directory(), [
      agentsPageQuery(agentsAfter ?? "", INDEX_PAGE),
      accountsPageQuery(from, INDEX_PAGE + 1, "User"),
      siteAdminsBetweenQuery(from, null, INDEX_PAGE),
    ] as const),
    ownFrom(s, owner, agentsAfter),
  ]);
  const sessions = new Map<string, ShownCompact>();
  for (const a of own?.agents ?? []) sessions.set(a.key.login, compactOf(a));
  const ownerOf = new Map<string, string>();
  const agentsShown = agentRows.slice(0, INDEX_PAGE);
  const lastAgent = agentsShown.at(-1);
  const admins = new Set(adminRows.map((a) => a.id));
  const shown = people.slice(0, INDEX_PAGE);
  const last = shown.at(-1);
  return {
    agents: {
      rows: agentsShown.map((a): Principal => {
        const login = `${a.owner}/${a.name}`;
        ownerOf.set(login, a.owner);
        return {
          name: login,
          kind: "agent",
          createdAt: a.created_at,
          ...(a.revoked === 1 ? { revoked: true } : {}),
          // How many repositories it reaches, as its home last counted (the directory's copy).
          reposCount: a.repos ?? undefined,
        };
      }),
      next:
        agentRows.length > INDEX_PAGE && lastAgent !== undefined
          ? `${lastAgent.owner}/${lastAgent.name}`.toLowerCase()
          : null,
      total: null,
    },
    others: [],
    users: {
      rows: shown.map((a): Principal => ({
        name: a.login,
        kind: "user",
        createdAt: a.created_at,
        reposCount: a.repos_count,
        ...(admins.has(a.id) ? { admin: true } : {}),
      })),
      next:
        people.length > INDEX_PAGE && last !== undefined
          ? `${String(last.id)}.${last.login.toLowerCase()}`
          : null,
      total: null,
    },
    sessions,
    ownerOf,
  };
}
