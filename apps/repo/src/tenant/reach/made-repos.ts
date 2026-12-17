// The repositories an agent made here, in its grant: one whose grant says it makes repositories
// reaches each it made, or an agent it started made, besides the repositories auth's grant names.
// The home keeps auth's grant as given (agent_grants.given) and the merged one as its limits, which
// everything that reads a grant reads. A repository that leaves this home, and an agent revoked or
// retired, drop only what was added.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Tenant from "../tenant.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import { storedGrant } from "./reach-grant.ts";
import * as ReachSql from "./reach-sql.ts";
import type { AgentGrant } from "./reach.ts";

/** `grant` as auth sent it, with the repositories here the agent made added while it says so. */
function withMade(
  sql: SqlStorage,
  accountId: number,
  grant: AgentGrant,
): AgentGrant {
  if (!grant.makesRepos || grant.repos === "all") return grant;
  const made = ReachSql.selectMadeRepos(sql, accountId);
  if (made.length === 0) return grant;
  return { ...grant, repos: [...new Set([...grant.repos, ...made])] };
}

/**
 * `agentId` just made a repository here (ReachOps.made): its limits take it in at once, not when auth
 * next sends its grant, so it reaches what it made from the start. Nothing for an agent with no
 * stored grant, or one that doesn't make repositories (withMade).
 */
function joined(sql: SqlStorage, agentId: number): void {
  const given = ReachSql.selectGiven(sql, agentId);
  if (given === undefined || given === null) return;
  const grant = storedGrant(given);
  if (grant === undefined || grant === null) return;
  ReachSql.updateLimits(
    sql,
    agentId,
    JSON.stringify(withMade(sql, agentId, grant)),
  );
}

/**
 * `repoId` left this home, purged or moved to another account: the agents that made it reach it
 * no longer through what they made, only as their grants name it. At most one per agent of a chain.
 */
function left(context: Tenant.Context, repoId: number): void {
  const { sql } = context;
  let narrowed = false;
  for (const agentId of ReachSql.deleteMadeRepo(sql, repoId)) {
    const given = ReachSql.selectGiven(sql, agentId);
    if (given === undefined || given === null) continue;
    const grant = storedGrant(given);
    if (grant === undefined || grant === null) continue;
    ReachSql.updateLimits(
      sql,
      agentId,
      JSON.stringify(withMade(sql, agentId, grant)),
    );
    narrowed = true;
  }
  // The repositories that hold their grants forget them, as when auth narrows one.
  if (narrowed) ReachAskersOps.changed(context);
}

export { joined, left, withMade };
