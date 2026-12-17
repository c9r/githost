// The agents aspect's DO SQL: AgentGrant, one row at an agent's object, by primary key.
import type { SqlStorage } from "@cloudflare/workers-types";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/agents/0001-initial.sql";
import migration0002 from "../../migrations/agents/0002-owned.sql";
import migration0003 from "../../migrations/agents/0003-tree.sql";
import migration0004 from "../../migrations/agents/0004-revoked.sql";
import migration0005 from "../../migrations/agents/0005-by-creator.sql";
import migration0006 from "../../migrations/agents/0006-member-left.sql";
import migration0007 from "../../migrations/agents/0007-retired-name.sql";
import migration0008 from "../../migrations/agents/0008-placeholder.sql";
import migration0009 from "../../migrations/agents/0009-chosen.sql";
import * as Agents from "./agents.ts";

/** The agents aspect's migrations, spread into the Domain's list. Append only. */
const agentsMigrations: readonly Migration[] = [
  { aspect: "agents", version: 1, name: "initial", sql: migration0001 },
  { aspect: "agents", version: 2, name: "owned", sql: migration0002 },
  { aspect: "agents", version: 3, name: "tree", sql: migration0003 },
  { aspect: "agents", version: 4, name: "revoked", sql: migration0004 },
  { aspect: "agents", version: 5, name: "by-creator", sql: migration0005 },
  { aspect: "agents", version: 6, name: "member-left", sql: migration0006 },
  { aspect: "agents", version: 7, name: "retired-name", sql: migration0007 },
  { aspect: "agents", version: 8, name: "placeholder", sql: migration0008 },
  { aspect: "agents", version: 9, name: "chosen", sql: migration0009 },
];

const OWNED_COLUMNS =
  "accountId, name, nameLc, displayName, creatorId, createdAt, made, revokedAt, placeholder";

/** An owned agent as stored: made as 0 or 1. */
type OwnedRow = {
  accountId: number;
  name: string;
  nameLc: string;
  displayName: string;
  creatorId: number;
  createdAt: number;
  made: number;
  revokedAt: number | null;
  placeholder: number;
};

/** One of the owner's agents, at the owner's object. */
interface Owned {
  readonly accountId: number;
  readonly name: string;
  readonly displayName: string;
  readonly creatorId: number;
  readonly createdAt: number;
  readonly made: boolean;
  readonly revokedAt: number | null;
  /** A placeholder for an identity from before githost: retired from the start (POST /agents/placeholders). */
  readonly placeholder: boolean;
}

function fromOwnedRow(row: OwnedRow): Owned {
  return {
    accountId: row.accountId,
    name: row.name,
    displayName: row.displayName,
    creatorId: row.creatorId,
    createdAt: row.createdAt,
    made: row.made === 1,
    revokedAt: row.revokedAt,
    placeholder: row.placeholder === 1,
  };
}

/** The owner's live agent by name (any case), made or under way; undefined when none. */
function selectLiveByName(sql: SqlStorage, name: string): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " +
        OWNED_COLUMNS +
        " FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NULL",
      name.toLowerCase(),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** Whether a retired agent of this owner had `name` (never taken again). */
function retiredNameHeld(sql: SqlStorage, name: string): boolean {
  return (
    sql
      .exec<{ accountId: number }>(
        "SELECT accountId FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NOT NULL LIMIT 1",
        name.toLowerCase(),
      )
      .toArray().length > 0
  );
}

/** The owner's retired agent that had `name` (any case), placeholder or real; undefined when none. */
function selectRetiredByName(sql: SqlStorage, name: string): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " +
        OWNED_COLUMNS +
        " FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NOT NULL ORDER BY retiredAt LIMIT 1",
      name.toLowerCase(),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** Whether one of the owner's agents is retired (0007's retiredAt); false when it isn't the owner's. */
function isRetired(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec<{
        retiredAt: number | null;
      }>("SELECT retiredAt FROM OwnedAgent WHERE accountId = ?", accountId)
      .toArray()[0]?.retiredAt != null
  );
}

/** One of the owner's agents by id, made or under way, live or revoked; undefined when none. */
function selectOwned(sql: SqlStorage, accountId: number): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " + OWNED_COLUMNS + " FROM OwnedAgent WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** Hold a name and an id for an agent whose construction is starting. */
function insertOwned(
  sql: SqlStorage,
  owned: Omit<Owned, "made" | "revokedAt">,
): Owned {
  return fromOwnedRow(
    sql
      .exec<OwnedRow>(
        "INSERT INTO OwnedAgent (" +
          OWNED_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?) RETURNING " +
          OWNED_COLUMNS,
        owned.accountId,
        owned.name,
        owned.name.toLowerCase(),
        owned.displayName,
        owned.creatorId,
        owned.createdAt,
        owned.placeholder ? 1 : 0,
      )
      .one(),
  );
}

/** The agent is constructed: it counts among the owner's live agents. */
function deleteUnmade(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM OwnedAgent WHERE accountId = ? AND made = 0 RETURNING accountId",
      accountId,
    )
    .toArray();
}

/**
 * A placeholder is constructed: made, and retired as of `at` (its name held for good, as a retired
 * agent's is). It never counts among the owner's live agents. Undefined when it was made already.
 */
function markPlaceholderMade(
  sql: SqlStorage,
  accountId: number,
  at: number,
): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "UPDATE OwnedAgent SET made = 1, retiredAt = ?, markedAt = ? " +
        "WHERE accountId = ? AND made = 0 AND placeholder = 1 RETURNING " +
        OWNED_COLUMNS,
      at,
      at,
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

function markMade(sql: SqlStorage, accountId: number): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "UPDATE OwnedAgent SET made = 1 WHERE accountId = ? AND made = 0 RETURNING " +
        OWNED_COLUMNS,
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  sql
    .exec("UPDATE AgentIds SET live = live + 1 WHERE id = 1 RETURNING live")
    .one();
  return fromOwnedRow(row);
}

/** A page of the owner's made, live agents by name, after `after` (lower-cased), at most `limit` + 1. */
function pageOwned(
  sql: SqlStorage,
  after: string | null,
  limit: number,
  creatorId: number | null = null,
  skip = 0,
): Owned[] {
  const rows =
    creatorId === null
      ? sql.exec<OwnedRow>(
          "SELECT " +
            OWNED_COLUMNS +
            " FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 AND nameLc > ? " +
            "ORDER BY nameLc LIMIT ? OFFSET ?",
          (after ?? "").toLowerCase(),
          limit + 1,
          skip,
        )
      : sql.exec<OwnedRow>(
          "SELECT " +
            OWNED_COLUMNS +
            " FROM OwnedAgent WHERE creatorId = ? AND retiredAt IS NULL AND made = 1 " +
            "AND nameLc > ? ORDER BY nameLc LIMIT ? OFFSET ?",
          creatorId,
          (after ?? "").toLowerCase(),
          limit + 1,
          skip,
        );
  return rows.toArray().map(fromOwnedRow);
}

/** An agent in a tree's page: how deep below its root, its path there (the cursor), its children. */
interface InTree extends Owned {
  readonly depth: number;
  readonly path: string;
  /** How many live agents it made: past the depth asked, where to look further. */
  readonly children: number;
  /** Who made the root it's under: the person heading its chain (a retired agent's id, where one made it). */
  readonly top: number | null;
}

/**
 * The made, live agents below `under` (made by it, by those, and so on), at most `depth` levels
 * down, depth first by name, after the cursor `after` (a page's last path), at most `limit` + 1.
 * `under` null: from the top, the agents no live agent here made (one whose maker retired is a root
 * until it moves up, so it's never in neither place). Names are joined with U+0001 in a
 * path, below any character a name holds, so a subtree sorts together.
 */
function pageTree(
  sql: SqlStorage,
  under: number | null,
  depth: number,
  after: string | null,
  limit: number,
): InTree[] {
  const rows = sql
    .exec<
      OwnedRow & {
        depth: number;
        path: string;
        children: number;
        top: number | null;
      }
    >(
      "WITH RECURSIVE T (id, depth, path, top) AS (" +
        "SELECT accountId, 1, nameLc, creatorId FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 AND " +
        "(CASE WHEN ? IS NULL THEN creatorId NOT IN (SELECT accountId FROM OwnedAgent " +
        "WHERE retiredAt IS NULL AND made = 1) " +
        "ELSE creatorId = ? END) " +
        "UNION ALL SELECT o.accountId, T.depth + 1, T.path || char(1) || o.nameLc, T.top " +
        "FROM T JOIN OwnedAgent o ON o.creatorId = T.id " +
        "WHERE T.depth < ? AND o.retiredAt IS NULL AND o.made = 1) " +
        "SELECT " +
        OWNED_COLUMNS.split(", ")
          .map((c) => "a." + c)
          .join(", ") +
        ", T.depth AS depth, T.path AS path, T.top AS top, " +
        "(SELECT count(*) FROM OwnedAgent c WHERE c.creatorId = T.id AND c.retiredAt IS NULL " +
        "AND c.made = 1) AS children " +
        "FROM T JOIN OwnedAgent a ON a.accountId = T.id WHERE T.path > ? " +
        "ORDER BY T.path LIMIT ?",
      under,
      under,
      depth,
      after ?? "",
      limit + 1,
    )
    .toArray();
  return rows.map((r) => ({
    ...fromOwnedRow(r),
    depth: r.depth,
    path: r.path,
    children: r.children,
    top: r.top,
  }));
}

/** Whether `id` is below `above`: made by it, or by one it made, and so on (MAX_CLAIMS_CHAIN up). */
function isBelow(sql: SqlStorage, id: number, above: number): boolean {
  return (
    sql
      .exec(
        "WITH RECURSIVE Up (headId, depth) AS (" +
          "SELECT creatorId, 1 FROM OwnedAgent WHERE accountId = ? " +
          "UNION ALL SELECT o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o " +
          "ON o.accountId = Up.headId WHERE Up.depth < ?) " +
          "SELECT 1 FROM Up WHERE headId = ? LIMIT 1",
        id,
        MAX_CLAIMS_CHAIN,
        above,
      )
      .toArray().length > 0
  );
}

/** How many live agents `creatorId` made here (the by-creator index). */
function selectCreatedCount(sql: SqlStorage, creatorId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM OwnedAgent WHERE creatorId = ? AND retiredAt IS NULL AND made = 1",
      creatorId,
    )
    .one().n;
}

/** How many live agents the owner has (kept). */
function selectLiveCount(sql: SqlStorage): number {
  return sql
    .exec<{ live: number }>("SELECT live FROM AgentIds WHERE id = 1")
    .one().live;
}

/** The next id from the owner's current block, or undefined when the block is spent. */
function takeId(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ taken: number }>(
      "UPDATE AgentIds SET next = next + 1 WHERE id = 1 AND next <= last RETURNING next - 1 AS taken",
    )
    .toArray()[0]?.taken;
}

/** A new block from the directory: its ids first..last, from now on. */
function setBlock(sql: SqlStorage, first: number, last: number): void {
  sql
    .exec(
      "UPDATE AgentIds SET next = ?, last = ? WHERE id = 1 RETURNING id",
      first,
      last,
    )
    .one();
}

type GrantRow = {
  version: number;
  limits: string | null;
};

/** The agent's grant and its version; undefined when the row is missing (not an agent). */
function selectGrant(
  sql: SqlStorage,
  accountId: number,
): Agents.GrantView | undefined {
  const row = sql
    .exec<GrantRow>(
      "SELECT version, limits FROM AgentGrant WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    version: row.version,
    grant: row.limits === null ? null : Agents.decodeGrant(row.limits),
  };
}

/** Write the agent's grant at `version`, made or replaced. */
function upsertGrant(
  sql: SqlStorage,
  accountId: number,
  view: Agents.GrantView,
): Agents.GrantView {
  const row = sql
    .exec<GrantRow>(
      "INSERT INTO AgentGrant (accountId, version, limits) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET version = excluded.version, limits = excluded.limits " +
        "RETURNING version, limits",
      accountId,
      view.version,
      view.grant === null ? null : JSON.stringify(view.grant),
    )
    .one();
  return {
    version: row.version,
    grant: row.limits === null ? null : Agents.decodeGrant(row.limits),
  };
}

/** A person's choice of the agent's grant (#105), or undefined: none, or no grant row. */
function selectChosen(
  sql: SqlStorage,
  accountId: number,
): Agents.Chosen | undefined {
  const row = sql
    .exec<{ chosen: string | null }>(
      "SELECT chosen FROM AgentGrant WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  if (row === undefined || row.chosen === null) return undefined;
  return Agents.decodeChosen(row.chosen);
}

/** Record a person's choice of the agent's grant, or clear it (null). */
function setChosen(
  sql: SqlStorage,
  accountId: number,
  chosen: Agents.Chosen | null,
): void {
  sql.exec(
    "UPDATE AgentGrant SET chosen = ? WHERE accountId = ?",
    chosen === null ? null : JSON.stringify(chosen),
    accountId,
  );
}

/** An agent's place in its tree, at its own object. */
interface Tree {
  readonly creatorId: number;
  /** Creator first, up to the root. */
  readonly chain: readonly number[];
}

type TreeRow = { creatorId: number; chain: string };

function decodeChain(text: string): number[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const ids = list.filter((v): v is number => typeof v === "number");
  if (!Array.isArray(value) || ids.length !== list.length)
    throw new Error("tree row: malformed chain");
  return ids;
}

/** The agent's tree row; undefined for an account that isn't an agent. */
function selectTree(sql: SqlStorage, accountId: number): Tree | undefined {
  const row = sql
    .exec<TreeRow>(
      "SELECT creatorId, chain FROM AgentTree WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { creatorId: row.creatorId, chain: decodeChain(row.chain) };
}

/** Make the agent's tree row, at its construction. */
function insertTree(sql: SqlStorage, accountId: number, tree: Tree): Tree {
  const row = sql
    .exec<TreeRow>(
      "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
        "RETURNING creatorId, chain",
      accountId,
      tree.creatorId,
      JSON.stringify(tree.chain),
    )
    .one();
  return { creatorId: row.creatorId, chain: decodeChain(row.chain) };
}

/**
 * The agent moves up to `to`, with `chain` (`to` first), while its creator is still `from`: its
 * creator retired. The row as it stands after; undefined when the account isn't an agent.
 */
function rechain(
  sql: SqlStorage,
  accountId: number,
  from: number,
  tree: Tree,
): Tree | undefined {
  sql
    .exec(
      "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? AND creatorId = ? " +
        "RETURNING accountId",
      tree.creatorId,
      JSON.stringify(tree.chain),
      accountId,
      from,
    )
    .toArray();
  return selectTree(sql, accountId);
}

/**
 * The agent's row in this owner's list, as of `at`: revoked or live, retired (for good: a later mark
 * never clears it) and its creator. False for an older mark than the last; undefined for an agent
 * this owner hasn't made.
 */
function markListed(
  sql: SqlStorage,
  accountId: number,
  mark: {
    readonly revoked: boolean;
    readonly retired: boolean;
    readonly creatorId: number;
    readonly at: number;
  },
): boolean | undefined {
  const row = sql
    .exec<{ markedAt: number }>(
      "SELECT markedAt FROM OwnedAgent WHERE accountId = ? AND made = 1",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  if (mark.at <= row.markedAt) return false;
  sql
    .exec(
      "UPDATE OwnedAgent SET revokedAt = ?, " +
        "retiredAt = CASE WHEN ? THEN coalesce(retiredAt, ?) ELSE retiredAt END, " +
        "creatorId = ?, markedAt = ? WHERE accountId = ? RETURNING accountId",
      mark.revoked ? mark.at : null,
      mark.retired ? 1 : 0,
      mark.at,
      mark.creatorId,
      mark.at,
      accountId,
    )
    .one();
  return true;
}

export type { InTree, Owned, Tree };
/** A member who left, as of `at`: a newer leaving starts the walk again; an older one is ignored. */
function putMemberLeft(sql: SqlStorage, memberId: number, at: number): boolean {
  return (
    sql
      .exec<{ memberId: number }>(
        "INSERT INTO MemberLeft (memberId, at, after) VALUES (?, ?, 0) " +
          "ON CONFLICT (memberId) DO UPDATE SET at = excluded.at, after = 0 " +
          "WHERE excluded.at > MemberLeft.at RETURNING memberId",
        memberId,
        at,
      )
      .toArray().length > 0
  );
}

/** The walk's cursor for `memberId`, or undefined when it's done. */
function selectMemberLeft(
  sql: SqlStorage,
  memberId: number,
): { readonly at: number; readonly after: number } | undefined {
  return sql
    .exec<{ at: number; after: number }>(
      "SELECT at, after FROM MemberLeft WHERE memberId = ?",
      memberId,
    )
    .toArray()[0];
}

/** Move the walk past `after`. */
function advanceMemberLeft(
  sql: SqlStorage,
  memberId: number,
  after: number,
): void {
  sql
    .exec(
      "UPDATE MemberLeft SET after = ? WHERE memberId = ? RETURNING memberId",
      after,
      memberId,
    )
    .toArray();
}

/** The walk is done. */
function deleteMemberLeft(sql: SqlStorage, memberId: number): void {
  sql
    .exec(
      "DELETE FROM MemberLeft WHERE memberId = ? RETURNING memberId",
      memberId,
    )
    .toArray();
}

/** Up to `limit` of the agents this account owns with ids past `after`, by id (the primary key). */
function ownedIdsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM OwnedAgent WHERE made = 1 AND accountId > ? " +
        "ORDER BY accountId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * The account heading each of these agents' chains: its creator, or its creator's, up through this
 * owner's agents to the first that isn't one. An agent whose creator this owner doesn't hold is left
 * out. Bounded by the deepest chain (MAX_CLAIMS_CHAIN).
 */
function selectHeads(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, number> {
  const rows = sql
    .exec<{ id: number; headId: number }>(
      "WITH RECURSIVE Up (id, headId, depth) AS (" +
        "SELECT accountId, creatorId, 1 FROM OwnedAgent WHERE accountId IN (SELECT value FROM json_each(?)) " +
        "UNION ALL SELECT Up.id, o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o ON o.accountId = Up.headId " +
        "WHERE Up.depth < ?) " +
        "SELECT id, headId FROM Up WHERE headId NOT IN (SELECT accountId FROM OwnedAgent)",
      JSON.stringify(ids),
      MAX_CLAIMS_CHAIN,
    )
    .toArray();
  return new Map(rows.map((r) => [r.id, r.headId]));
}

/**
 * Each of these agents' chains as this owner's record has it: its creator, its creator's, and so on
 * up through this owner's agents to the first account that isn't one, nearest first. Only made agents,
 * retired or not, answer: an id this owner doesn't hold, or one half-made, is left out. Each move keeps
 * `creatorId` current (markListed), so this is the agent's own AgentTree chain. Bounded by the
 * deepest chain (MAX_CLAIMS_CHAIN).
 */
function selectChains(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, readonly number[]> {
  const rows = sql
    .exec<{ id: number; upId: number; depth: number }>(
      "WITH RECURSIVE Up (id, upId, depth) AS (" +
        "SELECT accountId, creatorId, 1 FROM OwnedAgent WHERE made = 1 AND accountId IN (SELECT value FROM json_each(?)) " +
        "UNION ALL SELECT Up.id, o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o ON o.accountId = Up.upId " +
        "WHERE Up.depth < ?) " +
        "SELECT id, upId, depth FROM Up ORDER BY id, depth",
      JSON.stringify(ids),
      MAX_CLAIMS_CHAIN,
    )
    .toArray();
  const chains = new Map<number, number[]>();
  for (const { id, upId } of rows) {
    const chain = chains.get(id);
    if (chain === undefined) chains.set(id, [upId]);
    else chain.push(upId);
  }
  return chains;
}

/**
 * The live agents whose chains `headId` heads, nearest first, then by name: `limit` of their names,
 * and how many there are.
 */
function selectHeadedBy(
  sql: SqlStorage,
  headId: number,
  limit: number,
): { readonly names: readonly string[]; readonly total: number } {
  const rows = sql
    .exec<{ name: string; total: number }>(
      "WITH RECURSIVE Down (id, depth) AS (" +
        "SELECT accountId, 1 FROM OwnedAgent WHERE creatorId = ? AND retiredAt IS NULL AND made = 1 " +
        "UNION ALL SELECT o.accountId, Down.depth + 1 FROM Down JOIN OwnedAgent o ON o.creatorId = Down.id " +
        "AND o.retiredAt IS NULL AND o.made = 1 WHERE Down.depth < ?) " +
        "SELECT o.name, count(*) OVER () AS total FROM Down JOIN OwnedAgent o ON o.accountId = Down.id " +
        "WHERE o.revokedAt IS NULL ORDER BY Down.depth, o.nameLc LIMIT ?",
      headId,
      MAX_CLAIMS_CHAIN,
      limit,
    )
    .toArray();
  return { names: rows.map((r) => r.name), total: rows[0]?.total ?? 0 };
}

export {
  isRetired,
  selectChains,
  selectHeads,
  selectHeadedBy,
  retiredNameHeld,
  selectRetiredByName,
  markPlaceholderMade,
  agentsMigrations as migrations,
  putMemberLeft,
  selectMemberLeft,
  advanceMemberLeft,
  deleteMemberLeft,
  ownedIdsAfter,
  insertOwned,
  insertTree,
  deleteUnmade,
  markMade,
  markListed,
  rechain,
  pageOwned,
  pageTree,
  isBelow,
  selectGrant,
  selectLiveByName,
  selectCreatedCount,
  selectLiveCount,
  selectOwned,
  selectTree,
  setBlock,
  takeId,
  upsertGrant,
  selectChosen,
  setChosen,
};
