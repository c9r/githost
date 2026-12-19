// The role every agent here has on every repository here, by the rule that decides today and by the one
// that replaces it (an agent's own rows, at most its person's role: MECHANISMS.md §2), so the two can
// be compared on real Tenants before the new one decides. Nothing here writes: what the conversion
// would give is worked out from today's tables. test/role-compare.test.ts holds it to the conversion
// itself. The whole comparison goes when the new rule lands: this file, role-compare-ops.ts, its route,
// and auth's cron step (role-compare.ts) with its table.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";
import * as ReachSql from "./reach-sql.ts";

/** An agent with a fact here, and the accounts above it, its maker first, as this Tenant knows them. */
interface Compared {
  readonly id: number;
  readonly chain: readonly number[];
  /** The repositories its grant names; null where it names none, or isn't known here. */
  readonly names: readonly number[] | null;
}

/** What the conversion gives an agent on a repository: its rank, whether it counts as itself in a review, and whether branch or path limits hold it. */
interface Converted {
  readonly repoId: number;
  readonly rank: number;
  readonly itself: boolean;
  readonly limited: boolean;
}

const AGENT = String(AGENT_IDS);

const roleRank = (column: string): string =>
  "CASE " +
  column +
  " WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3 WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END";

/** Where an agent with any fact here is found, by id: each a seek, or a scan of a table of the Tenant's own. */
const SOURCES = [
  "SELECT MIN(account_id) AS id FROM accounts WHERE kind = 'Bot' AND account_id > ?",
  "SELECT MIN(account_id) AS id FROM access WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM members WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM team_members WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM agent_grants WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM made_agents WHERE account_id > ?",
] as const;

/** The ids in a JSON list. */
function idsOf(json: string): number[] {
  const list: unknown = JSON.parse(json);
  return Array.isArray(list)
    ? list.filter((x): x is number => Number.isSafeInteger(x))
    : [];
}

/** The next agent with a fact here past `after`, by id; undefined past the last. */
function nextAgent(sql: SqlStorage, after: number): Compared | undefined {
  const from = Math.max(after, AGENT_IDS - 1);
  let id: number | null = null;
  for (const source of SOURCES) {
    const found = sql.exec<{ id: number | null }>(source, from).one().id;
    if (found !== null && (id === null || found < id)) id = found;
  }
  if (id === null) return undefined;
  const { chain, names } = sql
    .exec<{ chain: string; names: string | null }>(
      "SELECT " +
        CHAIN +
        " AS chain, " +
        NAMES +
        " AS names FROM (SELECT ?1 AS id) i " +
        CHAIN_FROM +
        GRANT_FROM,
      id,
    )
    .one();
  return {
    id,
    chain: idsOf(chain),
    names: names === null ? null : idsOf(names),
  };
}

const CHAIN_FROM =
  "LEFT JOIN accounts a ON a.account_id = i.id LEFT JOIN made_agents m ON m.account_id = i.id";
const CHAIN =
  "CASE WHEN json_valid(m.chain) AND json_type(m.chain) = 'array' THEN m.chain" +
  " WHEN json_valid(a.chain) AND json_type(a.chain) = 'array' THEN a.chain ELSE '[]' END";

const GRANT_FROM = " LEFT JOIN agent_grants g ON g.account_id = i.id";
const NAMES =
  "CASE WHEN m.seen_at IS NOT NULL THEN m.repos" +
  " WHEN json_type(g.limits, '$.repos') = 'array' THEN json_extract(g.limits, '$.repos') END";

/** Whether `x` is an organization's own agent here, whose grant was its role. */
const ownAgent = (x: string): string =>
  "EXISTS (SELECT 1 FROM agent_grants og JOIN accounts oa ON oa.account_id = og.account_id" +
  " JOIN tenant ot WHERE og.account_id = " +
  x +
  " AND oa.kind = 'Bot' AND oa.owner_id = ot.tenant_id AND ot.kind = 'Organization')";

/** A member of the organization under a base role, where the organization owns `p`. */
const baseStanding =
  "EXISTS (SELECT 1 FROM tenant t JOIN members m ON m.account_id = s.id JOIN base b ON b.id = 1" +
  " WHERE t.kind = 'Organization' AND b.role IS NOT NULL AND COALESCE(p.owner_id, t.tenant_id) = t.tenant_id)";

/** In a team with a role on `p`, where the organization owns it. */
const teamStanding =
  "EXISTS (SELECT 1 FROM tenant t JOIN team_members tm ON tm.account_id = s.id" +
  " JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = p.repo_id" +
  " WHERE t.kind = 'Organization' AND p.owner_id = t.tenant_id)";

/** An organization's own agent's rank on `p`: its grant's, where it names the repository. */
const GRANTED_RANK =
  "(SELECT CASE" +
  " WHEN EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = p.repo_id AND so.account_id = s.id) THEN 0" +
  " WHEN COALESCE(p.owner_id, t.tenant_id) <> t.tenant_id THEN 0" +
  " WHEN g.limits IS NULL THEN EXISTS (SELECT 1 FROM base b WHERE b.id = 1 AND b.role IS NOT NULL)" +
  " WHEN NOT (json_extract(g.limits, '$.repos') = 'all' OR EXISTS (" +
  "SELECT 1 FROM json_each(g.limits, '$.repos') j WHERE j.value = p.repo_id)) THEN 0" +
  " WHEN json_extract(g.limits, '$.scopes.administration') = 'write' THEN 5" +
  " WHEN EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') x WHERE x.value = 'write') THEN 3" +
  " ELSE 1 END FROM agent_grants g JOIN tenant t WHERE g.account_id = s.id)";

/** One link's rank on `p`, as the conversion counts it: 6 where it limits nothing. */
const LINK_RANK =
  "CASE WHEN l.n = 0 AND s.own THEN " +
  GRANTED_RANK +
  " WHEN l.n > 0 AND (" +
  ownAgent("l.link") +
  " OR EXISTS (SELECT 1 FROM links b JOIN agent_made_repos m ON m.agent_id = b.link AND m.repo_id = p.repo_id" +
  " WHERE b.n < l.n)) THEN 6" +
  " WHEN l.last = 0 AND EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = p.repo_id AND so.account_id = l.link) THEN 0" +
  " ELSE COALESCE(NULLIF(MAX(CASE WHEN p.owner_id = l.link THEN 5 ELSE 0 END," +
  " COALESCE((SELECT " +
  roleRank("a.role") +
  " FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = l.link), 0)," +
  " CASE WHEN t.kind = 'Organization' AND COALESCE(p.owner_id, t.tenant_id) = t.tenant_id THEN MAX(" +
  "COALESCE((SELECT CASE m.role WHEN 'owner' THEN 5 ELSE COALESCE((SELECT " +
  roleRank("b.role") +
  " FROM base b WHERE b.id = 1), 0) END FROM members m WHERE m.account_id = l.link), 0)," +
  " COALESCE((SELECT MAX(" +
  roleRank("g.role") +
  ") FROM team_grants g JOIN team_members tm ON tm.team_id = g.team_id" +
  " WHERE g.repo_id = p.repo_id AND tm.account_id = l.link), 0)) ELSE 0 END), 0)," +
  " CASE WHEN l.last = 1 THEN 0 ELSE 6 END) END";

const ROOT = "(SELECT l.link FROM links l WHERE l.last = 1)";

/** Whose tree its role on `p` comes from, as access.giver_root: null for nobody's. */
const GIVER =
  "CASE WHEN (SELECT COUNT(*) FROM links) > 1 AND p.owner_id IS NOT s.id" +
  " AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = s.id" +
  " AND (a.giver_root IS NULL OR a.giver_root NOT IN (SELECT link FROM links)))" +
  " AND NOT " +
  baseStanding +
  " AND NOT " +
  teamStanding +
  " THEN " +
  ROOT +
  " ELSE (SELECT a.giver_root FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = s.id" +
  " AND NOT (a.giver_root IN (SELECT link FROM links) AND (" +
  baseStanding +
  " OR " +
  teamStanding +
  "))) END";

/** Whether `p` is one the agent's role may differ on from its role everywhere else. */
const APART =
  "(p.owner_id <> (SELECT tenant_id FROM tenant)" +
  " OR EXISTS (SELECT 1 FROM json_each(s.names) j WHERE j.value = p.repo_id)" +
  " OR EXISTS (SELECT 1 FROM links l WHERE EXISTS (SELECT 1 FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = l.link)" +
  " OR EXISTS (SELECT 1 FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id" +
  " WHERE tm.account_id = l.link AND g.repo_id = p.repo_id)" +
  " OR EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = p.repo_id AND so.account_id = l.link)" +
  " OR EXISTS (SELECT 1 FROM agent_made_repos m WHERE m.agent_id = l.link AND m.repo_id = p.repo_id)))";

/** A grant that names repositories reaches no other but by a row of the agent's own. */
const NAMED =
  "(s.names IS NULL OR EXISTS (SELECT 1 FROM json_each(s.names) j WHERE j.value = p.repo_id)" +
  " OR EXISTS (SELECT 1 FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = s.id))";

/** Whether its own row's branch and path limits still hold it there once it's converted. */
const LIMITED =
  "(s.own = 0 AND p.owner_id IS NOT s.id" +
  " AND EXISTS (SELECT 1 FROM access a WHERE a.repo_id = p.repo_id AND a.account_id = s.id" +
  " AND (a.refs IS NOT NULL OR a.paths IS NOT NULL))" +
  " AND NOT EXISTS (SELECT 1 FROM tenant t JOIN members m ON m.account_id = s.id JOIN base b ON b.id = 1" +
  " WHERE t.kind = 'Organization' AND b.role IN ('write', 'maintain', 'admin'))" +
  " AND NOT EXISTS (SELECT 1 FROM tenant t JOIN team_members tm ON tm.account_id = s.id" +
  " JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = p.repo_id" +
  " WHERE t.kind = 'Organization' AND g.role IN ('write', 'maintain', 'admin')))";

/**
 * The conversion's steps for one agent, over a page of the repositories here: the agent (`s`), its
 * links (`last`: the one a person made), its rank and giver on each (`p`, 0 standing for every
 * repository it has no other role on), then what its rows say of each.
 */
const CONVERTED =
  "WITH s AS (SELECT i.id, " +
  CHAIN +
  " AS chain, " +
  NAMES +
  " AS names, " +
  ownAgent("i.id") +
  " AS own FROM (SELECT ?1 AS id) i " +
  CHAIN_FROM +
  GRANT_FROM +
  ")," +
  " up AS (SELECT 0 AS n, id AS link FROM s UNION ALL SELECT c.key + 1, c.value FROM s JOIN json_each(s.chain) c" +
  " WHERE c.value >= " +
  AGENT +
  " AND NOT EXISTS (SELECT 1 FROM json_each(s.chain) x WHERE x.key < c.key AND x.value < " +
  AGENT +
  "))," +
  " links AS MATERIALIZED (SELECT n, link, n = (SELECT MAX(n) FROM up) AS last FROM up)," +
  " page AS (SELECT * FROM (SELECT repo_id, owner_id FROM repos WHERE repo_id > ?2 ORDER BY repo_id LIMIT ?3)" +
  " UNION ALL SELECT 0, NULL)," +
  " roles AS MATERIALIZED (SELECT p.repo_id, p.owner_id, s.id, (SELECT MIN(5, MIN(" +
  LINK_RANK +
  ")) FROM links l JOIN tenant t) AS rank, " +
  GIVER +
  " AS giver, " +
  APART +
  " AS apart, " +
  NAMED +
  " AS named, " +
  LIMITED +
  " AS limited FROM page p JOIN s)," +
  " decided AS (SELECT p.repo_id, p.owner_id, p.id, p.limited," +
  " CASE WHEN NOT p.apart THEN (CASE WHEN e.named THEN e.rank ELSE 0 END) WHEN p.named THEN p.rank" +
  " WHEN e.named THEN e.rank ELSE 0 END AS rank," +
  " CASE WHEN p.apart AND p.named THEN p.giver ELSE e.giver END AS giver" +
  " FROM roles p JOIN roles e ON e.repo_id = 0 WHERE p.repo_id <> 0)" +
  " SELECT repo_id AS repoId, CASE WHEN owner_id = id THEN 5 ELSE rank END AS rank," +
  " (owner_id = id OR (rank > 0 AND (giver IS NULL OR giver NOT IN (SELECT value FROM json_each(?4))))) AS itself," +
  " (limited AND rank > 0) AS limited FROM decided ORDER BY repo_id";

/** What the conversion gives `agent` on each of the next `limit` repositories past `after`. */
function converted(
  sql: SqlStorage,
  agent: Compared,
  after: number,
  limit: number,
): Converted[] {
  return sql
    .exec<{ repoId: number; rank: number; itself: number; limited: number }>(
      CONVERTED,
      agent.id,
      after,
      limit,
      JSON.stringify([agent.id, ...agent.chain]),
    )
    .toArray()
    .map((r) => ({
      repoId: r.repoId,
      rank: r.rank,
      itself: r.itself === 1,
      limited: r.limited === 1,
    }));
}

/** Whether `accountId`'s own row's branch or path limits hold it on `repoId` today (reach-ops.ts narrowing). */
function limitedNow(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean {
  const row = ReachSql.selectAccess(sql, repoId, accountId);
  if (row === undefined || (row.refs === null && row.paths === null))
    return false;
  return (
    ReachSql.rankOn(sql, repoId, accountId, { public: true, direct: false }) <
    ReachSql.rankOf("write")
  );
}

export type { Compared, Converted };
export { converted, limitedNow, nextAgent };
