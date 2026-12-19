// The agents aspect's DO SQL: AgentGrant, one row at an agent's object, by primary key.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ChainSince from "@githost/lib/chain-since";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import { MAX_AGENT_ID } from "@githost/directory/read";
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
import migration0010 from "../../migrations/agents/0010-listing.sql";
import migration0011 from "../../migrations/agents/0011-listed-tokens.sql";
import migration0012 from "../../migrations/agents/0012-retold.sql";
import migration0013 from "../../migrations/agents/0013-tell-home.sql";
import migration0014 from "../../migrations/agents/0014-ask-retired.sql";
import migration0015 from "../../migrations/agents/0015-ask-stopped.sql";
import migration0016 from "../../migrations/agents/0016-ask-goals.sql";
import since0001 from "../../migrations/chain-since/0001-initial.sql";
import machine0001 from "../../migrations/agents-machine/0001-ask-machine.sql";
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
  { aspect: "agents", version: 10, name: "listing", sql: migration0010 },
  {
    aspect: "agents",
    version: 11,
    name: "listed-tokens",
    sql: migration0011,
  },
  { aspect: "agents", version: 12, name: "retold", sql: migration0012 },
  { aspect: "agents", version: 13, name: "tell-home", sql: migration0013 },
  { aspect: "agents", version: 14, name: "ask-retired", sql: migration0014 },
  { aspect: "agents", version: 15, name: "ask-stopped", sql: migration0015 },
  // A table of its own, so an aspect of its own.
  { aspect: "chain-since", version: 1, name: "initial", sql: since0001 },
  { aspect: "agents", version: 16, name: "ask-goals", sql: migration0016 },
  // An aspect of its own, after the table it fills.
  {
    aspect: "agents-machine",
    version: 1,
    name: "ask-machine",
    sql: machine0001,
  },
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
  // Its listing: under its creator's path when the creator is one of this owner's live agents.
  sql
    .exec(
      "UPDATE OwnedAgent SET path = coalesce((SELECT c.path FROM OwnedAgent c WHERE c.accountId = ? " +
        "AND c.made = 1 AND c.retiredAt IS NULL), '') || ? " +
        "WHERE accountId = ? RETURNING accountId",
      row.creatorId,
      pathSegment(accountId),
      accountId,
    )
    .one();
  bumpCreated(sql, row.creatorId, 1);
  return fromOwnedRow(row);
}

/** One id's segment of a path: 16 hex digits, so paths sort as the chain does, siblings by id. */
function pathSegment(accountId: number): string {
  return accountId.toString(16).padStart(16, "0");
}

/** The characters of one path segment. */
const SEGMENT = 16;

/** The first id after a subtree's prefix: no hex digit sorts after "g". */
const PATH_END = "g";

/** A creator's count of live agents it made, moved by `by` (a creator this owner doesn't hold: none). */
function bumpCreated(sql: SqlStorage, creatorId: number, by: 1 | -1): void {
  sql
    .exec(
      "UPDATE OwnedAgent SET created = max(created + ?, 0) WHERE accountId = ? RETURNING accountId",
      by,
      creatorId,
    )
    .toArray();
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

/** The path of one of this owner's live agents; undefined when it has none here. */
function selectPath(sql: SqlStorage, accountId: number): string | undefined {
  return (
    sql
      .exec<{ path: string | null }>(
        "SELECT path FROM OwnedAgent WHERE accountId = ? AND made = 1 AND retiredAt IS NULL",
        accountId,
      )
      .toArray()[0]?.path ?? undefined
  );
}

/** The ids of a path, root first. */
function idsOfPath(path: string): number[] {
  const ids: number[] = [];
  for (let i = 0; i + SEGMENT <= path.length; i += SEGMENT)
    ids.push(Number.parseInt(path.slice(i, i + SEGMENT), 16));
  return ids;
}

/** How many agents of this owner are above the one at `path`. */
function depthOfPath(path: string): number {
  return Math.max(path.length / SEGMENT - 1, 0);
}

/**
 * The made, live agents below `under` (made by it, by those, and so on), at most `depth` levels
 * down, in path order (the chain, siblings as they were made), after the cursor `after` (a page's
 * last path), at most `limit` + 1. `under` null: every agent from the top. One range of the path
 * index: rows read follow the page, never the tree. Below `depth` levels the range is read and
 * skipped, so a shallow page of a deep tree reads more; the pages ask MAX depth.
 */
function pageTree(
  sql: SqlStorage,
  under: number | null,
  depth: number,
  after: string | null,
  limit: number,
): InTree[] {
  const prefix = under === null ? "" : selectPath(sql, under);
  if (prefix === undefined) return [];
  const from = after !== null && after > prefix ? after : prefix;
  const maxLength = prefix.length + depth * SEGMENT;
  const rows = sql
    .exec<OwnedRow & { path: string; created: number }>(
      "SELECT " +
        OWNED_COLUMNS +
        ", path, created FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 " +
        "AND path > ? AND path < ? AND length(path) <= ? ORDER BY path LIMIT ?",
      from,
      prefix + PATH_END,
      maxLength,
      limit + 1,
    )
    .toArray();
  const roots = new Set(rows.map((r) => idsOfPath(r.path)[0] ?? r.accountId));
  const tops = selectCreators(sql, [...roots]);
  const base = under === null ? 0 : depthOfPath(prefix) + 1;
  return rows.map((r) => {
    const root = idsOfPath(r.path)[0] ?? r.accountId;
    return {
      ...fromOwnedRow(r),
      depth: depthOfPath(r.path) - base + 1,
      path: r.path,
      children: r.created,
      top: tops.get(root) ?? null,
    };
  });
}

/** Each of these agents' creators (one row each). */
function selectCreators(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, number> {
  if (ids.length === 0) return new Map();
  const rows = sql
    .exec<{ accountId: number; creatorId: number }>(
      "SELECT accountId, creatorId FROM OwnedAgent WHERE accountId IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray();
  return new Map(rows.map((r) => [r.accountId, r.creatorId]));
}

// ---- The owner's tree (MECHANISMS.md §1): its order and counts are here; each agent's state is
// its home Tenant's listing row (account/run, account/spend, account/grant), read by id. 0010's
// state columns are no longer written or read; a later landing drops them.

/** The tree's columns past the owned ones. */
const LISTING_COLUMNS = "path, created";

type ListingRow = OwnedRow & {
  readonly path: string | null;
  readonly created: number;
};

/** One of the owner's agents where its tree has it: its path, depth and how many it made. */
interface Listing extends Owned {
  readonly path: string;
  readonly depth: number;
  readonly created: number;
}

function fromListingRow(row: ListingRow): Listing {
  const path = row.path ?? pathSegment(row.accountId);
  return {
    ...fromOwnedRow(row),
    path,
    depth: depthOfPath(path),
    created: row.created,
  };
}

/** One of the owner's made agents, live or not, where its tree has it; undefined when none. */
function selectListing(
  sql: SqlStorage,
  accountId: number,
): Listing | undefined {
  const row = sql
    .exec<ListingRow>(
      "SELECT " +
        OWNED_COLUMNS +
        ", " +
        LISTING_COLUMNS +
        " FROM OwnedAgent WHERE accountId = ? AND made = 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromListingRow(row);
}

/** Several of the owner's agents where the tree has them, by id (a page's: at most a page). */
function selectListings(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, Listing> {
  if (ids.length === 0) return new Map();
  const rows = sql
    .exec<ListingRow>(
      "SELECT " +
        OWNED_COLUMNS +
        ", " +
        LISTING_COLUMNS +
        " FROM OwnedAgent WHERE accountId IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray();
  return new Map(rows.map((r) => [r.accountId, fromListingRow(r)]));
}

/**
 * The agent told where its live session runs (session/listed, for RunnerPlacement): true when
 * `generation` is newer than the last kept, which it now is; false for an older one, or an agent
 * this owner hasn't made.
 */
function putGeneration(
  sql: SqlStorage,
  agentId: number,
  generation: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE OwnedAgent SET listedGeneration = ? WHERE accountId = ? AND made = 1 " +
          "AND listedGeneration < ? RETURNING accountId",
        generation,
        agentId,
        generation,
      )
      .toArray().length === 1
  );
}

/** Where asking the owner's agents to tell their home stands; undefined: nothing left to ask. */
function selectRetell(
  sql: SqlStorage,
): { readonly after: number; readonly queued: boolean } | undefined {
  const row = sql
    .exec<{ after: number; queued: number }>(
      "SELECT after, queued FROM AgentsRetell",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { after: row.after, queued: row.queued === 1 };
}

function setRetellQueued(sql: SqlStorage): void {
  sql.exec("UPDATE AgentsRetell SET queued = 1 RETURNING id").toArray();
}

/** The page up to `after` has been asked (its successor is queued); null: the last one has. */
function setRetellAfter(sql: SqlStorage, after: number | null): void {
  if (after === null)
    sql.exec("DELETE FROM AgentsRetell RETURNING id").toArray();
  else
    sql.exec("UPDATE AgentsRetell SET after = ? RETURNING id", after).toArray();
}

/** The next `limit` of the agents the owner made, retired ones too, above `after`, by id. */
function selectMadeAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM OwnedAgent WHERE accountId > ? AND made = 1 ORDER BY accountId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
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
  // A block from before ids were kept under GraphQL's Int (directory LEGACY_AGENT_IDS) gives out no
  // more: the next agent takes a new block, so its id fits.
  return sql
    .exec<{ taken: number }>(
      "UPDATE AgentIds SET next = next + 1 WHERE id = 1 AND next <= last AND next <= ? RETURNING next - 1 AS taken",
      MAX_AGENT_ID,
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

/** Since when each account above the agent has been; undefined for one that never moved. */
function selectSince(
  sql: SqlStorage,
  accountId: number,
): ChainSince.Since | undefined {
  const row = sql
    .exec<{ since: string }>(
      "SELECT since FROM ChainSince WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : ChainSince.decode(row.since);
}

/**
 * The agent moves to `tree`'s creator and chain at `at`, while its creator is still `from`: adopted,
 * handed on, or passed up as its creator retired. Whoever is new above it reads its transcripts from
 * `at`. The row as it stands after; undefined when the account isn't an agent.
 */
function rechain(
  sql: SqlStorage,
  accountId: number,
  from: number,
  tree: Tree,
  at: number,
): Tree | undefined {
  const was = selectTree(sql, accountId);
  if (was === undefined || was.creatorId !== from) return was;
  sql.exec(
    "INSERT INTO ChainSince (accountId, since) VALUES (?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET since = excluded.since",
    accountId,
    ChainSince.encode(
      ChainSince.movedTo(
        selectSince(sql, accountId),
        was.chain,
        tree.chain,
        at,
      ),
    ),
  );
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
): Marked | false | undefined {
  const row = sql
    .exec<{
      markedAt: number;
      creatorId: number;
      retiredAt: number | null;
      revokedAt: number | null;
      path: string | null;
    }>(
      "SELECT markedAt, creatorId, retiredAt, revokedAt, path FROM OwnedAgent WHERE accountId = ? AND made = 1",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  if (mark.at <= row.markedAt) return false;
  const retiring = mark.retired && row.retiredAt === null;
  const moving =
    !retiring && row.retiredAt === null && mark.creatorId !== row.creatorId;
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
  if (retiring) {
    bumpCreated(sql, row.creatorId, -1);
    return { repath: null };
  }
  if (!moving || row.path === null) return { repath: null };
  // Moved to another creator (its creator retired, or a reassign): its path follows, now; those
  // below it follow a page at a time (repathPage, from the agents/repath message).
  bumpCreated(sql, row.creatorId, -1);
  bumpCreated(sql, mark.creatorId, 1);
  const to = sql
    .exec<{ path: string }>(
      "UPDATE OwnedAgent SET path = coalesce((SELECT c.path FROM OwnedAgent c WHERE c.accountId = ? " +
        "AND c.made = 1 AND c.retiredAt IS NULL), '') || ? WHERE accountId = ? RETURNING path",
      mark.creatorId,
      pathSegment(accountId),
      accountId,
    )
    .one().path;
  return { repath: to === row.path ? null : { from: row.path, to } };
}

/** A subtree whose root's path changed: those below `from` are to be below `to`. */
interface Repath {
  readonly from: string;
  readonly to: string;
}

/** A mark applied: and, when it moved the agent, the paths below it to move after it. */
interface Marked {
  readonly repath: Repath | null;
}

/** Most paths one repath step rewrites: a fixed cost per alarm, whatever the subtree's size. */
const REPATH_PAGE = 50;

/**
 * One page of a subtree's move: up to REPATH_PAGE live agents still under `from` go under `to`. True
 * when a page was full, so more may be left. Each agent's path is rewritten once.
 */
function repathPage(sql: SqlStorage, repath: Repath): boolean {
  const moved = sql
    .exec(
      "UPDATE OwnedAgent SET path = ? || substr(path, ?) WHERE accountId IN (" +
        "SELECT accountId FROM OwnedAgent WHERE path > ? AND path < ? AND retiredAt IS NULL AND made = 1 " +
        "ORDER BY path LIMIT ?) RETURNING accountId",
      repath.to,
      repath.from.length + 1,
      repath.from,
      repath.from + PATH_END,
      REPATH_PAGE,
    )
    .toArray().length;
  return moved === REPATH_PAGE;
}

export type { InTree, Listing, Marked, Owned, Repath, Tree };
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
        "SELECT id, headId FROM Up WHERE NOT EXISTS (SELECT 1 FROM OwnedAgent h WHERE h.accountId = Up.headId)",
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
  selectMadeAfter,
  selectRetell,
  setRetellAfter,
  setRetellQueued,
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
  putGeneration,
  repathPage,
  selectListing,
  selectListings,
  selectPath,
  pathSegment,
  isBelow,
  selectGrant,
  selectLiveByName,
  selectCreatedCount,
  selectLiveCount,
  selectOwned,
  selectSince,
  selectTree,
  setBlock,
  takeId,
  upsertGrant,
  selectChosen,
  setChosen,
};
