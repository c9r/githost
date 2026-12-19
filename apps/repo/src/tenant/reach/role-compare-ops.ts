// `GET /reach/compare` (auth `role-compare`): a page of every agent here against every repository here,
// its role by today's rule beside the one its own rows would give (role-compare-sql.ts). It answers
// counts and where to go on from, never a name or an id, and changes nothing.
import { isAgentId } from "@githost/directory/read";
import type * as Tenant from "../tenant.ts";
import type * as Reach from "./reach.ts";
import * as RoleCompareSql from "./role-compare-sql.ts";
import * as ReachSql from "./reach-sql.ts";

/**
 * Pairs of an agent and a repository one page compares: under 100 rows read for each (both rules' rank
 * for its whole chain, and whose review and which branch limits count), so a page reads under 2,500.
 */
const PAIRS = 25;
/** Agents one page looks at, when there are few repositories or none. */
const AGENTS = 25;

const OWN = { public: false, direct: true } as const;

/** One page past `from`. The bound is in pairs, not time: an object's clock stands still while it computes. */
function comparePage(
  { sql }: Pick<Tenant.Context, "sql">,
  from: Reach.ComparedTo,
): Reach.RoleComparison {
  const counts = { pairs: 0, roles: 0, reviews: 0, limits: 0 };
  let at = from;
  for (let looked = 0; looked < AGENTS && counts.pairs < PAIRS; looked++) {
    const agent = RoleCompareSql.nextAgent(sql, at.agentId - 1);
    if (agent === undefined) return { ...counts, next: null };
    const after = agent.id === at.agentId ? at.repoId : 0;
    const limit = PAIRS - counts.pairs;
    const rows = RoleCompareSql.converted(sql, agent, after, limit);
    const accounts = [agent.id, ...agent.chain];
    const person = agent.chain.find((id) => !isAgentId(id));
    // The new rule's agent is capped by the person at its chain's root, and has nothing with none there.
    const most = (repoId: number): number =>
      agent.chain.length === 0
        ? ReachSql.rankOf("admin")
        : person === undefined
          ? 0
          : ReachSql.rankOn(sql, repoId, person, OWN);
    for (const row of rows) {
      const now = ReachSql.chainRankOn(sql, row.repoId, accounts, OWN);
      const then = Math.min(row.rank, most(row.repoId));
      counts.pairs++;
      // can() refuses it what its grant doesn't name, by either rule: no role there changes anything.
      if (agent.names !== null && !agent.names.includes(row.repoId)) continue;
      if (now !== then) counts.roles++;
      // Where it has no role, whose review its would be decides nothing.
      if (now === 0 || then === 0) continue;
      const maker = agent.chain[0];
      if (
        maker !== undefined &&
        isAgentId(maker) &&
        ReachSql.countsItself(sql, row.repoId, accounts, 0) !== row.itself
      )
        counts.reviews++;
      // Branch and path limits hold only who could write.
      if (
        Math.min(now, then) >= ReachSql.rankOf("write") &&
        RoleCompareSql.limitedNow(sql, row.repoId, agent.id) !== row.limited
      )
        counts.limits++;
    }
    at =
      rows.length < limit
        ? { agentId: agent.id + 1, repoId: 0 }
        : { agentId: agent.id, repoId: rows.at(-1)?.repoId ?? 0 };
  }
  return { ...counts, next: at };
}

export { comparePage };
