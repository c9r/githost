// /agents, "Users and agents": who works in the viewer's repositories, or an org's. The agents
// are the owner's own (auth's listAgents, with each one's session and budget), then the agents of
// other owners granted its repositories; the users are the people holding a direct grant on any
// of its repositories (its Tenant's grantees). The owner's agents page by name; the grantees, people
// and others' agents together, by the Tenant's cursor.
//
// Who main listed besides (people with a role by team, org membership or base role, site
// administrators, and every org member's view of its people) waits on gap viewer-people.
//
// Bounds, in subrequests: auth agents 1, tenant grantees 1, directory names 1.
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { isAgentId, namedByIds } from "@githost/directory/read";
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

/** A Tenant grantees cursor, as a paging key: `<accountId>.<login lowered>`, never a comma. */
export const granteeKey = (k: string): boolean =>
  /^\d{1,16}\.[^,\s]{1,200}$/.test(k);

/** One list's page: its rows, the next page's key (null: the last), and how many in all. */
export interface IndexList {
  readonly rows: readonly Principal[];
  readonly next: string | null;
  /** Exact where the source counts (auth's agents); null where it doesn't (the grantees). */
  readonly total: number | null;
}

export interface PeopleIndex {
  /** The owner's own agents; null when the viewer may not list them. */
  readonly agents: IndexList | null;
  /** Other owners' agents granted the owner's repositories, from this page of grantees. */
  readonly others: readonly Principal[];
  /** Null: the viewer may not list them (an org's member: only its owners may, for now). */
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

/** The grantees after `after`: a cursor the Tenant refuses (400) reads from the start. */
async function granteesFrom(
  t: Tenant.DomainAccess,
  owner: AgentsOwner,
  after: string | null,
): Promise<Tenant.Reach.GranteesAnswer | null> {
  const read = (from: string | null) =>
    unlessRefused(
      Tenant.grantees(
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

/**
 * The owner's agents after `agentsAfter` and those granted its repositories after `usersAfter`,
 * each a page of INDEX_PAGE.
 */
export async function peopleIndex(
  s: Services,
  owner: AgentsOwner,
  agentsAfter: string | null,
  usersAfter: string | null,
): Promise<PeopleIndex> {
  const [agents, grantees] = await s.withSeal(async (on) => {
    s.budget.spend("auth agents");
    s.budget.spend("tenant grantees");
    const t = await tenantAccess(s, on);
    return Promise.all([
      unlessRefused(
        AgentsClient.listAgents(
          await accountAccess(s, on),
          { accountId: owner.id },
          { after: agentsAfter, limit: INDEX_PAGE, creator: null },
        ),
      ),
      granteesFrom(t, owner, usersAfter),
    ]);
  });
  const own = new Set((agents?.agents ?? []).map((a) => a.key.accountId));
  // The owner's own agents are its Agents list already.
  const granted = (grantees?.people ?? []).filter((p) => !own.has(p.accountId));
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    granted.map((p) => p.accountId),
  );
  const sessions = new Map<string, ShownCompact>();
  // Revoked last, as main sorted them: within the page, since auth pages by name.
  const listed = [...(agents?.agents ?? [])].sort(
    (a, b) => Number(a.key.revoked) - Number(b.key.revoked),
  );
  const agentRows = listed.map((a): Principal => {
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
  const others: Principal[] = [];
  const userRows: Principal[] = [];
  for (const p of granted) {
    if (isAgentId(p.accountId)) {
      const a = named.agents.get(p.accountId);
      if (a === undefined) continue;
      ownerOf.set(a.login, a.owner);
      others.push({
        name: a.login,
        kind: "agent",
        createdAt: null,
        reposCount: p.repos,
      });
      continue;
    }
    const a = named.accounts.get(p.accountId);
    if (a !== undefined)
      userRows.push({
        name: a.login,
        kind: "user",
        createdAt: a.createdAt,
        reposCount: p.repos,
      });
  }
  return {
    agents:
      agents === null
        ? null
        : { rows: agentRows, next: agents.next, total: agents.total },
    others,
    // An org's members don't list its people here yet (main showed them every source's).
    users:
      grantees === null
        ? gap("viewer-people", null)
        : { rows: userRows, next: grantees.next, total: null },
    sessions,
    ownerOf,
  };
}
