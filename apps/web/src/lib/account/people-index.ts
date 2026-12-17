// /agents: the agents in the viewer's repositories, or an org's. The owner's own (auth's listAgents,
// with each one's session and budget), by name; then the agents of other owners granted its
// repositories, each with the role it has, from the first page of everyone the owner's Tenant holds.
// People aren't listed: an organization's people page has them.
//
// A site administrator's "Everyone here" lists every agent and every person in the directory instead:
// agents by owner/name, people by login with how many repositories each owns.
//
// Bounds, in subrequests: auth agents 1, the Tenant's Users 1, and the directory 1 for other owners'
// agents, when there are any (their names and their repositories', in one batch); a site
// administrator's: the directory 1 and auth agents 1 (their own agents' sessions).
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import {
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
  /** What it has spent and of what budget, in dollars (null: no budget), where auth listed it. */
  readonly spend?:
    | { readonly spent: number; readonly budget: number | null }
    | undefined;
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
  /** Other owners' agents granted the owner's repositories, from the first page of who's there. */
  readonly others: readonly Principal[];
  /** Whether more people and agents have access than that page held, so `others` may miss some. */
  readonly moreOthers: boolean;
  /** Everyone on the instance, for its administrator; null elsewhere. */
  readonly users: IndexList | null;
  /** Each agent's session, as its row shows it: out of budget while it has one live reads so. */
  readonly sessions: ReadonlyMap<string, ShownCompact>;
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
export function compactOf(a: Agents.Listed): ShownCompact {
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
    // auth keeps micro-dollars.
    spend:
      a.budget === null
        ? undefined
        : {
            spent: a.budget.spent / 1_000_000,
            budget:
              a.budget.budget === null ? null : a.budget.budget / 1_000_000,
          },
  };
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
 * The owner's agents after `agentsAfter`, a page of INDEX_PAGE by name, and other owners' agents in
 * its repositories. `usersAfter` pages an administrator's list of people, where `everyone`.
 */
export async function peopleIndex(
  s: Services,
  owner: AgentsOwner,
  agentsAfter: string | null,
  usersAfter: string | null,
  opts: { readonly everyone: boolean },
): Promise<PeopleIndex> {
  if (opts.everyone) return everyoneIndex(s, owner, usersAfter, agentsAfter);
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
      unlessRefused(
        Tenant.users(
          t,
          { tenantId: owner.id },
          { after: null, limit: INDEX_PAGE },
        ),
      ),
    ]);
  });
  const sessions = new Map<string, ShownCompact>();
  const own = ownAgentRows(agents, sessions);
  // Its own agents, where auth lists them, are its rows already.
  const others = (users?.users ?? []).filter(
    (u) =>
      isAgentId(u.accountId) && !(u.standing === "agent" && agents !== null),
  );
  return {
    agents: own,
    others: others.length === 0 ? [] : await otherRows(s, others),
    moreOthers: (users?.next ?? null) !== null,
    users: null,
    sessions,
  };
}

/**
 * An owner's first page of agents by name, each with its session: for an organization the viewer
 * owns, whose agents join theirs on /agents. One call; null where auth refuses.
 */
export async function ownerAgents(
  s: Services,
  owner: AgentsOwner,
): Promise<{
  readonly agents: IndexList | null;
  readonly sessions: ReadonlyMap<string, ShownCompact>;
}> {
  const page = await s.withSeal(async (on) => {
    s.budget.spend("auth agents of an organization you own");
    return unlessRefused(
      AgentsClient.listAgents(
        await accountAccess(s, on),
        { accountId: owner.id },
        { after: null, limit: INDEX_PAGE, creator: null },
      ),
    );
  });
  const sessions = new Map<string, ShownCompact>();
  return { agents: ownAgentRows(page, sessions), sessions };
}

/** Other owners' agents, each with the role it has on every repository and where a grant gives more. One call. */
async function otherRows(
  s: Services,
  rows: readonly Tenant.Reach.User[],
): Promise<Principal[]> {
  // The first REPOS_NAMED in row order; a row with one past them says "and more".
  const named = new Set(
    rows
      .flatMap((u) => u.repos.map((r) => r.repoId))
      .filter((id, i, all) => all.indexOf(id) === i)
      .slice(0, REPOS_NAMED),
  );
  s.budget.spend("directory names and repositories");
  const [agentRows, repoRows] = await batch(await s.directory(), [
    agentsByIdsQuery(rows.map((u) => u.accountId)),
    reposByIdsQuery([...named]),
  ] as const);
  const agents = new Map(agentRows.map((a) => [a.id, a]));
  const repoName = new Map(repoRows.map((r) => [r.id, `${r.owner}/${r.name}`]));
  return rows.flatMap((u): Principal[] => {
    const a = agents.get(u.accountId);
    if (a === undefined) return [];
    const every = u.all === null ? undefined : verbOf(u.all);
    return [
      {
        accountId: u.accountId,
        name: `${a.owner}/${a.name}`,
        kind: "agent",
        createdAt: null,
        ...(a.revoked === 1 ? { revoked: true } : {}),
        repos: u.repos.flatMap((r) => {
          const name = repoName.get(r.repoId);
          const role = verbOf(r.role);
          return name === undefined || role === every ? [] : [{ name, role }];
        }),
        // One the page didn't name (past the batch's, or no longer ready) is more to see.
        reposMore: u.more || u.repos.some((r) => !repoName.has(r.repoId)),
        ...(every === undefined ? {} : { every }),
      },
    ];
  });
}

/** The owner's own agents, as their rows show them: revoked last, within the page, since auth pages by name. */
function ownAgentRows(
  agents: Agents.Page | null,
  sessions: Map<string, ShownCompact>,
): IndexList | null {
  if (agents === null) return null;
  const rows = [...agents.agents]
    .sort((a, b) => Number(a.key.revoked) - Number(b.key.revoked))
    .map((a): Principal => {
      sessions.set(a.key.login, compactOf(a));
      return {
        accountId: a.key.accountId,
        name: a.key.login,
        kind: "agent",
        createdAt: a.createdAt,
        revoked: a.key.revoked,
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
  const agentsShown = agentRows.slice(0, INDEX_PAGE);
  const lastAgent = agentsShown.at(-1);
  const admins = new Set(adminRows.map((a) => a.id));
  const shown = people.slice(0, INDEX_PAGE);
  const last = shown.at(-1);
  return {
    agents: {
      rows: agentsShown.map((a): Principal => {
        const login = `${a.owner}/${a.name}`;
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
    moreOthers: false,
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
  };
}
