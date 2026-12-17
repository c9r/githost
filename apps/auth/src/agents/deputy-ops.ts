// An organization's agent administering the organization's other agents (product-head's decision,
// 2026-12-16, on rev-authority's rule): agents: write on an organization means all of its agents,
// not only those one made. Never wider than the deputy's own grant:
// - narrowing, stopping (saying who and why) and funding are free, on any agent not above it;
// - widening, starting, waking, steering (a goal, a role, the words a start or a goal carries) and
//   retiring only while the agent's whole grant, after the change, lies within the deputy's;
// - nothing on itself or on any agent above it in its chain.
// So no agent reaches through another what its own grant doesn't: rev-authority's deputy case (A
// widens B, then B widens A) is refused at its first step, since B's grant isn't within A's.
// An agent in the other's chain acts by the chain rules it always had (isChainMember); this is for
// one outside it.
import { isAgentId } from "@githost/directory/read";
import { excessOf } from "@githost/lib/grant";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "./agents-ops.ts";
import * as AgentsSql from "./agents-sql.ts";
import type * as Agents from "./agents.ts";

/** An organization's agent acting on another of its agents, outside that one's chain. */
interface Deputy {
  readonly id: number;
  readonly login: string;
  /** What its own grant covers, read at its Account (AgentsOps.coverOf): never null for an organization's agent. */
  readonly grant: Agents.Grant | null;
}

/**
 * The caller as a deputy of this agent's organization, or undefined when it isn't one: an agent of
 * the same organization, outside this agent's chain, never this agent nor one it's under, whose own
 * grant has agents: write (or no grant) and hasn't ended, and whose person is an owner of the
 * organization now (its Tenant, 1). A person's agents have none: their person owns them all. What
 * its grant covers is read at its Account (1). Two calls at most, and none for any other caller.
 */
async function deputyOf(
  access: Account.ContextAccess,
  now: number,
): Promise<Deputy | undefined> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "agent" ||
    principal.id === entity.accountId ||
    principal.owner !== entity.ownerId ||
    // One it's under: nothing, not even a stop.
    principal.chain.includes(entity.accountId)
  )
    return undefined;
  const chain =
    AgentsSql.selectTree(access.context.sql, entity.accountId)?.chain ?? [];
  if (chain.includes(principal.id)) return undefined;
  // An organization's agents only: a person's are headed by the person, who is its owner. And the
  // person it's rooted in, who handed it agents: write, must own the organization still.
  const person = principal.chain.find(
    (id) => !isAgentId(id) && id !== entity.ownerId,
  );
  if (
    person === undefined ||
    !(await AccountOps.orgStandingOf(access, entity.ownerId, person)).owner
  )
    return undefined;
  // What its grant covers: an organization's agent with no grant covers only what Repo gives it
  // (ORG_NO_GRANT), which has no agents: write, so it's no deputy.
  const { covers: grant } = await AgentsOps.grantAt(access, principal.id);
  if (
    grant !== null &&
    (grant.scopes["agents"] !== "write" ||
      (grant.expiresAt !== null && grant.expiresAt <= now))
  )
    return undefined;
  return { id: principal.id, login: principal.login, grant };
}

/** Whether `grant` (null: unrestricted) lies wholly within the deputy's. */
function isWithin(deputy: Deputy, grant: Agents.Grant | null): boolean {
  if (deputy.grant === null) return true;
  if (grant === null) return false;
  return excessOf(deputy.grant, grant).length === 0;
}

/**
 * 403 unless the agent, with `grant` (its grant after the change, or as it stands), lies within the
 * deputy's: what it would widen, start, wake, steer or retire. Names what's beyond, and who can.
 */
function requireWithin(
  deputy: Deputy,
  grant: Agents.Grant | null,
  what: string,
): void {
  if (isWithin(deputy, grant)) return;
  const beyond =
    deputy.grant === null || grant === null
      ? ["every repository"]
      : excessOf(deputy.grant, grant);
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      deputy.login +
      " may " +
      what +
      " only an agent whose grant lies within its own, and this one's holds more (" +
      beyond.join(", ") +
      "). It may stop it; an owner of the organization, or an agent whose grant covers it, may " +
      what +
      " it",
  });
}

/**
 * What the agent's own grant covers as it stands here (AgentsOps.coverOf): an organization's agent
 * with no grant covers ORG_NO_GRANT, never everything, so a deputy may act on it.
 */
function grantHere(context: Account.Context): Agents.Grant | null {
  return AgentsOps.coverOf(
    context,
    AgentsSql.selectGrant(context.sql, context.entity.accountId)?.grant ?? null,
  );
}

export type { Deputy };
export { deputyOf, grantHere, isWithin, requireWithin };
