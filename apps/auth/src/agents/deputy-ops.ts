// An agent administering its owner's other agents (product-head's decision, 2026-12-16, on
// rev-authority's rule, widened by #105): agents: write in an owner means all of its agents, not only
// those one made, and grants don't nest, so what the deputy's own grant holds doesn't bound what it
// does to them. It narrows, widens, stops, funds, starts, wakes, steers and retires any agent not
// above it; only a person's choice of an agent's grant (Agents.Chosen) holds against its writes, and
// the choice made for the deputy holds what it widens. Nothing on itself or on any agent above it.
// An agent in the other's chain acts by the chain rules it always had (isChainMember); this is for
// one outside it.
import { isAgentId } from "@githost/directory/read";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "./agents-ops.ts";
import * as AgentsSql from "./agents-sql.ts";
import type * as Agents from "./agents.ts";

/** An owner's agent acting on another of its agents, outside that one's chain. */
interface Deputy {
  readonly id: number;
  readonly login: string;
  /** The choice a person made of its own grant, which holds what it widens; null: none. */
  readonly chosen: Agents.Chosen | null;
}

/**
 * The caller as a deputy of this agent's owner, or undefined when it isn't one: an agent of the same
 * owner, outside this agent's chain, never this agent nor one it's under, whose own grant has
 * agents: write (or no grant) and hasn't ended. For an organization's agents, the person it's rooted
 * in, who handed it agents: write, is an owner of the organization now (its Tenant, 1); a person's
 * agents are all rooted in that person. Its grant and its choice are read at its Account (1). Two
 * calls at most, and none for any other caller.
 */
function deputyOf(
  access: Account.ContextAccess,
  now: number,
): Promise<Deputy | undefined> {
  return AccountOps.askOnce(access, "deputy", () => askDeputy(access, now));
}

async function askDeputy(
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
  const person = principal.chain.find((id) => !isAgentId(id));
  if (
    person === undefined ||
    (person !== entity.ownerId &&
      !(await AccountOps.orgStandingOf(access, entity.ownerId, person)).owner)
  )
    return undefined;
  // What its grant covers: an organization's agent with no grant covers only what Repo gives it
  // (ORG_NO_GRANT), which has no agents: write, so it's no deputy.
  const { covers: grant, chosen } = await AgentsOps.grantAt(
    access,
    principal.id,
  );
  if (
    grant !== null &&
    (grant.scopes["agents"] !== "write" ||
      (grant.expiresAt !== null && grant.expiresAt <= now))
  )
    return undefined;
  return { id: principal.id, login: principal.login, chosen };
}

export type { Deputy };
export { deputyOf };
