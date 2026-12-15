// /agents, "Users and agents": who works in the viewer's repositories, or an org's. The agents
// are the owner's own (auth's listAgents, with each one's session and budget); the users are the
// people holding a direct grant on any of the owner's repositories (its Tenant's grantees). Each
// list pages by key on its own.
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

/** A compact session as a row shows it: `exhausted` when its budget is spent. */
export type ShownCompact = Omit<Compact, "state"> & {
  readonly state: Compact["state"] | "exhausted";
};
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";

/** How many of each list a page shows. */
export const INDEX_PAGE = 50;

/** One list's page: its rows, and the next page's key (null: the last). */
export interface IndexList {
  readonly rows: readonly Principal[];
  readonly next: string | null;
}

export interface PeopleIndex {
  readonly agents: IndexList;
  /** Null: the viewer may not list them (an org's member; its owners may). */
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
 * The owner's agents after `agentsAfter` and the people in its repositories after `usersAfter`,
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
    return Promise.all([
      AgentsClient.listAgents(
        await accountAccess(s, on),
        { accountId: owner.id },
        { after: agentsAfter, limit: INDEX_PAGE, creator: null },
      ),
      Tenant.grantees(
        await tenantAccess(s, on),
        { tenantId: owner.id },
        { after: usersAfter, limit: INDEX_PAGE },
      ).catch((e: unknown) => {
        // An org's member reads its agents, not who it has granted (its owners do); an agent
        // viewer has no Tenant of its own (404).
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return null;
        throw e;
      }),
    ]);
  });
  // Its agents are on the Agents list: the Users list is people.
  const people = (grantees?.people ?? []).filter(
    (p) => !isAgentId(p.accountId),
  );
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    people.map((p) => p.accountId),
  );
  const sessions = new Map<string, ShownCompact>();
  const agentRows = agents.agents.map((a): Principal => {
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
  const userRows = people.flatMap((p): Principal[] => {
    const a = named.accounts.get(p.accountId);
    return a === undefined
      ? []
      : [
          {
            name: a.login,
            kind: "user",
            createdAt: a.createdAt,
            reposCount: p.repos,
          },
        ];
  });
  return {
    agents: { rows: agentRows, next: agents.next },
    users: grantees === null ? null : { rows: userRows, next: grantees.next },
    sessions,
  };
}
