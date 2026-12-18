// What an agent may use, as its page shows it to the people it answers to: the saved keys it was given, across
// the repositories that gave them (its home keeps which: Tenant.agentKeyUses). Each key's "Change" is its own page
// in its repository's settings (keyPage), where taking it away already lives. Never a key's value: none is ever read
// here.
//
// Who sees it: the agent's home answers the agent, its chain and the home's owners, on a full credential, and 404
// to anyone else. A refusal leaves the keys out (`keys: null`), so the rest of the page stands.
//
// Bounds, in subrequests: readAgentKeys 1 (the agent's home, which asks at most KEY_REPOS repositories' keys objects
// and the directory itself). A page past KEY_REPOS repositories is `next`.

import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** One key an agent was given, for a row on its page. */
export interface AgentKey {
  /** The key's own page, where it's changed or taken away: `/rhea/ledger/settings/keys/7`. Null for a repository
   * the directory doesn't have now, such as one being deleted. */
  readonly href: string | null;
  readonly name: string;
  readonly number: number;
  /** `rhea/ledger`; null as for `href`. */
  readonly repository: string | null;
  /** Whether the viewer's role there lets them take it away: a hint the repository settles. Null: not known. */
  readonly mayTakeAway: boolean | null;
  /** A person's login or an agent's `owner/name`; null for one the directory doesn't have now. */
  readonly givenBy: string | null;
  readonly givenAt: number;
  /** When it stops being the agent's; null: until it's taken away. */
  readonly until: number | null;
  /** When the agent last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

export interface AgentKeys {
  /** Its keys, by repository then name; null when the viewer may not see them. */
  readonly keys: readonly AgentKey[] | null;
  /** The `after` of the next page of repositories; null: that's all. */
  readonly next: number | null;
}

/** The agent: its id and its owner's, as the directory has them. */
export interface AgentRef {
  readonly id: number;
  readonly ownerId: number;
}

/** A refusal that means "not yours to see", which leaves that part out; anything else is the page's failure. */
const refused = (error: unknown): boolean =>
  error instanceof HttpError &&
  (error.status === 401 || error.status === 403 || error.status === 404);

const keysOf = (uses: Tenant.Reach.AgentKeyUses): AgentKey[] =>
  uses.repos.flatMap((repo) =>
    [...repo.keys]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((k) => ({
        href:
          repo.fullName === null
            ? null
            : "/" + repo.fullName + "/settings/keys/" + String(k.number),
        name: k.name,
        number: k.number,
        repository: repo.fullName,
        mayTakeAway: repo.mayTakeAway,
        givenBy: k.givenByLogin,
        givenAt: k.givenAt,
        until: k.until,
        lastUsedAt: k.lastUsedAt,
      })),
  );

/** The agent's keys, a page of repositories from `after` (a previous answer's `next`). */
export async function readAgentKeys(
  s: Services,
  agent: AgentRef,
  after: number | null = null,
): Promise<AgentKeys> {
  const env = await s.env();
  const uses = await s
    .withSeal(async (on) => {
      s.budget.spend("tenant agent keys");
      return Tenant.agentKeyUses(
        { TenantDomain: env.TenantDomain, token: on ?? undefined },
        { tenantId: agent.ownerId },
        agent.id,
        after,
      );
    })
    .catch((error: unknown) => {
      if (refused(error)) return null;
      throw error;
    });
  return shownOf(uses);
}

/** What the page shows from the home's answer (null: refused, so the keys are left out). */
export function shownOf(uses: Tenant.Reach.AgentKeyUses | null): AgentKeys {
  return {
    keys: uses === null ? null : keysOf(uses),
    next: uses === null ? null : uses.next,
  };
}
