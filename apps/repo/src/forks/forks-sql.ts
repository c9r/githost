// The forks aspect's tables (migrations/forks): fork_network (one row), fork_held, forks and fork_outgoing;
// and fork_pull_heads, the heads of fork pulls stored here, whose migrations are an aspect of their own
// (migrations/fork-pull-heads). Every read is one row, or one keyset page of
// forks_created.
import { pastCounting } from "@githost/lib/page-skip";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/forks/0001-forks.sql";
import migration0002 from "../../migrations/forks/0002-outgoing.sql";
import migration0003 from "../../migrations/forks/0003-held.sql";
import migration0004 from "../../migrations/forks/0004-made-by.sql";
import migration0005 from "../../migrations/forks/0005-reserved.sql";
import migration0006 from "../../migrations/forks/0006-head-told.sql";
import migration0008 from "../../migrations/forks/0008-count.sql";
import migration0009 from "../../migrations/forks/0009-recount.sql";
import pullHeads0001 from "../../migrations/fork-pull-heads/0001-fork-pull-heads.sql";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";

/**
 * forks.made_by (4), added where a Repo's forks table doesn't have it, so every Repo's table has the same
 * shape. ALTER TABLE has no IF NOT EXISTS: the table's columns are read first.
 */
function madeByColumn(storage: DurableObjectStorage): void {
  const has =
    storage.sql
      .exec("SELECT 1 FROM pragma_table_info('forks') WHERE name = 'made_by'")
      .toArray().length > 0;
  if (!has) storage.sql.exec("ALTER TABLE forks ADD COLUMN made_by INTEGER");
}

const forksMigrations: readonly Migration[] = [
  { aspect: "forks", version: 1, name: "forks", sql: migration0001 },
  { aspect: "forks", version: 2, name: "outgoing", sql: migration0002 },
  { aspect: "forks", version: 3, name: "held", sql: migration0003 },
  { aspect: "forks", version: 4, name: "made-by", sql: migration0004 },
  { aspect: "forks", version: 5, name: "reserved", sql: migration0005 },
  { aspect: "forks", version: 6, name: "head-told", sql: migration0006 },
  { aspect: "forks", version: 7, name: "made-by-column", run: madeByColumn },
  { aspect: "forks", version: 8, name: "count", sql: migration0008 },
  { aspect: "forks", version: 9, name: "recount", sql: migration0009 },
  {
    aspect: "fork-pull-heads",
    version: 1,
    name: "fork-pull-heads",
    sql: pullHeads0001,
  },
];

/**
 * Head `head` tells this repository of its event `seq` (deleted, or restored): false when it told a
 * later one already, so this one arrived late.
 */
function hearHead(sql: SqlStorage, head: number, seq: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO fork_heads_told (head_repo_id, seq) VALUES (?1, ?2) " +
          "ON CONFLICT (head_repo_id) DO UPDATE SET seq = ?2 WHERE seq <= ?2 RETURNING seq",
        head,
        seq,
      )
      .toArray().length > 0
  );
}

/** Base `base` has pulls from branch `ref` here. */
function trackOutgoing(sql: SqlStorage, ref: string, base: number): void {
  sql.exec(
    "INSERT OR IGNORE INTO fork_outgoing (head_ref, base_repo_id) VALUES (?, ?)",
    ref,
    base,
  );
}

const hasOutgoing = (sql: SqlStorage, ref: string): boolean =>
  sql
    .exec("SELECT 1 FROM fork_outgoing WHERE head_ref = ? LIMIT 1", ref)
    .toArray().length > 0;

/** The bases with pulls from `ref`, after base id `after`, at most `limit`: one range of the key. */
function selectOutgoing(
  sql: SqlStorage,
  ref: string,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ base: number }>(
      "SELECT base_repo_id AS base FROM fork_outgoing WHERE head_ref = ? AND base_repo_id > ? ORDER BY base_repo_id LIMIT ?",
      ref,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.base);
}

/** The bases with pulls from any branch here, after base id `after`, at most `limit`. */
function selectOutgoingBases(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ base: number }>(
      "SELECT DISTINCT base_repo_id AS base FROM fork_outgoing WHERE base_repo_id > ? ORDER BY base_repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.base);
}

function dropOutgoing(sql: SqlStorage, ref: string, base: number): void {
  sql.exec(
    "DELETE FROM fork_outgoing WHERE head_ref = ? AND base_repo_id = ?",
    ref,
    base,
  );
}

/**
 * `keys` are borrowed here and listed nowhere: for the pulls of deleted head `head`, or, under this
 * repository's own id, for a merge-upstream about to list them.
 */
function hold(sql: SqlStorage, head: number, keys: readonly string[]): void {
  for (const key of keys)
    sql.exec(
      "INSERT OR IGNORE INTO fork_held (key, head_repo_id) VALUES (?, ?)",
      key,
      head,
    );
}

/** Head `head` needs `keys` no longer: those of them no other deleted head does. */
function letGo(
  sql: SqlStorage,
  head: number,
  keys: readonly string[],
): string[] {
  return keys.filter((key) => {
    sql.exec(
      "DELETE FROM fork_held WHERE key = ? AND head_repo_id = ?",
      key,
      head,
    );
    return (
      sql.exec("SELECT 1 FROM fork_held WHERE key = ? LIMIT 1", key).toArray()
        .length === 0
    );
  });
}

const isHeld = (sql: SqlStorage, key: string): boolean =>
  sql.exec("SELECT 1 FROM fork_held WHERE key = ? LIMIT 1", key).toArray()
    .length > 0;

/** Held keys, at most `limit`, all under the first one's owner: a delete's grant names one. */
function selectHeld(sql: SqlStorage, limit: number): string[] {
  const [first] = sql
    .exec<{ key: string }>("SELECT key FROM fork_held ORDER BY key LIMIT 1")
    .toArray();
  if (first === undefined) return [];
  const owner = first.key.slice(0, first.key.indexOf("/") + 1);
  return sql
    .exec<{ key: string }>(
      "SELECT DISTINCT key FROM fork_held WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
      owner.length,
      owner,
      limit,
    )
    .toArray()
    .map((r) => r.key);
}

/** No head holds `keys` any longer: this repository's purge gave them back. */
function dropHeld(sql: SqlStorage, keys: readonly string[]): void {
  for (const key of keys) sql.exec("DELETE FROM fork_held WHERE key = ?", key);
}

/** The network this repository is in, or undefined before it has a parent or a fork. */
function selectNetwork(sql: SqlStorage): number | undefined {
  const [row] = sql
    .exec<{ network_id: number }>("SELECT network_id FROM fork_network")
    .toArray();
  return row?.network_id;
}

/** Join network `networkId`: a no-op once in one (a repository's network never changes). */
function setNetwork(sql: SqlStorage, networkId: number): number {
  sql.exec(
    "INSERT OR IGNORE INTO fork_network (one, network_id) VALUES (1, ?)",
    networkId,
  );
  return selectNetwork(sql) ?? networkId;
}

/** Record a direct fork, and the account that made it (an agent, or its owner), null if no one signed in. */
function insertFork(
  sql: SqlStorage,
  fork: Forks.Val,
  madeBy: Repo.AccountId | null,
): void {
  const added = sql.exec(
    "INSERT OR IGNORE INTO forks (repo_id, owner_id, name, visibility, created_at, made_by) VALUES (?, ?, ?, ?, ?, ?)",
    fork.repoId,
    fork.ownerId,
    fork.name,
    fork.visibility,
    fork.createdAt,
    madeBy,
  ).rowsWritten;
  if (added > 0 && fork.visibility === "public") countFork(sql, 1);
}

/** fork_count moves by `by` (the migration made its row). */
function countFork(sql: SqlStorage, by: 1 | -1): void {
  sql.exec(
    "UPDATE fork_count SET public = max(public + ?, 0) WHERE one = 1",
    by,
  );
}

/**
 * Fork `repoId` was deleted (`gone`), or restored: its row says so, and a public one moves the count.
 * Nothing for a repository that isn't a fork of this one, or a telling that changes nothing.
 */
function markForkGone(sql: SqlStorage, repoId: number, gone: boolean): void {
  const [row] = sql
    .exec<{ visibility: string }>(
      "UPDATE forks SET gone = ?1 WHERE repo_id = ?2 AND gone != ?1 RETURNING visibility",
      gone ? 1 : 0,
      repoId,
    )
    .toArray();
  if (row?.visibility === "public") countFork(sql, gone ? -1 : 1);
}

/** The most of a reader's own private forks counted: past it, the count says that many. */
const OWN_COUNTED = 100;

/**
 * The reader's own private direct forks not deleted (by owner or maker), as the list shows them beside
 * the public ones: at most OWN_COUNTED rows, by index.
 */
function selectOwnForkCount(sql: SqlStorage, viewer: number): number {
  const [row] = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM forks WHERE gone = 0 AND visibility != 'public' " +
        "AND (owner_id = ?1 OR made_by = ?1) LIMIT ?2)",
      viewer,
      OWN_COUNTED,
    )
    .toArray();
  return row?.n ?? 0;
}

/** Whether the one recount (forks/recount) is still to be queued. One row. */
function recountDue(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM fork_count WHERE one = 1 AND recounted = 0")
      .toArray().length > 0
  );
}

function setRecounted(sql: SqlStorage): void {
  sql.exec("UPDATE fork_count SET recounted = 1 WHERE one = 1");
}

/** A page of fork rows not yet marked gone, by id, after `after`. */
function selectLiveForks(
  sql: SqlStorage,
  after: number,
  limit: number,
): { readonly repoId: number; readonly createdAt: number }[] {
  return sql
    .exec<{ repoId: number; createdAt: number }>(
      "SELECT repo_id AS repoId, created_at AS createdAt FROM forks WHERE repo_id > ? AND gone = 0 ORDER BY repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** GitHub's forks_count: this repository's public direct forks not deleted. One row. */
function selectForkCount(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ public: number }>("SELECT public FROM fork_count WHERE one = 1")
    .toArray();
  return row?.public ?? 0;
}

const hasFork = (sql: SqlStorage, repoId: number): boolean =>
  sql.exec("SELECT 1 FROM forks WHERE repo_id = ?", repoId).toArray().length >
  0;

/** Where a list page starts: before this (createdAt, repoId), newest first. */
interface ForksCursor {
  readonly createdAt: number;
  readonly repoId: number;
}

/** How many forks one page looks through at most. */
const FORKS_SCAN = 1_000;

/**
 * A page of forks the caller may see (public, or owned or made by `viewer`), newest first, before `before`.
 * Made by: an agent's fork is its person's, so its maker is how the agent finds it. No other of its
 * person's private forks is listed to it, since its grant may not reach them.
 * Reads at most FORKS_SCAN rows, so a run of private forks costs a bounded scan: `next` then resumes
 * after the last row scanned. A page asked by its number (`skip` forks passed over) counts through
 * the first page's scan, so the two agree, and is refused where that ends before the page fills.
 */
function selectForks(
  sql: SqlStorage,
  viewer: number | null,
  before: ForksCursor | null,
  limit: number,
  skip = 0,
): Forks.List {
  const rows = sql.exec<{
    repoId: number;
    ownerId: number;
    name: string;
    visibility: Repo.Visibility;
    createdAt: number;
    madeBy: number | null;
  }>(
    "SELECT repo_id AS repoId, owner_id AS ownerId, name, visibility, created_at AS createdAt, made_by AS madeBy FROM forks " +
      "WHERE (created_at, repo_id) < (?, ?) ORDER BY created_at DESC, repo_id DESC LIMIT ?",
    before?.createdAt ?? Number.MAX_SAFE_INTEGER,
    before?.repoId ?? Number.MAX_SAFE_INTEGER,
    FORKS_SCAN,
  );
  const forks: Forks.Val[] = [];
  const sees = (r: {
    visibility: Repo.Visibility;
    ownerId: number;
    madeBy: number | null;
  }): boolean =>
    r.visibility === "public" ||
    (viewer !== null && (r.ownerId === viewer || r.madeBy === viewer));
  let last: ForksCursor | null = null;
  let scanned = 0;
  let passed = 0;
  for (const r of rows) {
    scanned++;
    last = { createdAt: r.createdAt, repoId: r.repoId };
    if (!sees(r)) continue;
    const fork: Forks.Val = {
      repoId: r.repoId,
      ownerId: r.ownerId,
      name: r.name,
      visibility: r.visibility,
      createdAt: r.createdAt,
    };
    if (passed < skip) passed++;
    else if (forks.push(fork) === limit) break;
  }
  const more = scanned === FORKS_SCAN || forks.length === limit;
  if (skip > 0 && more && forks.length < limit) throw pastCounting();
  return {
    forks,
    next:
      more && last !== null
        ? String(last.createdAt) + "." + String(last.repoId)
        : null,
  };
}

/** A list cursor (`<createdAt>.<repoId>`), or undefined when it isn't one. */
function parseCursor(raw: string): ForksCursor | undefined {
  const m = /^(\d{1,16})\.(\d{1,16})$/.exec(raw);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  return { createdAt: Number(m[1]), repoId: Number(m[2]) };
}

// ---- the heads of pulls from forks, stored here (forks-copy.ts) ----

type PullHeadRow = {
  readonly heldOid: string | null;
  readonly bytes: number;
  readonly missingOid: string | null;
  readonly missing: string | null;
  readonly due: number | null;
};

const MISSING: readonly Pulls.HeadMissing[] = [
  "too-large",
  "repo-limit",
  "unreadable",
  "gone",
  "failed",
];

/** Pull `number`'s stored head, or undefined when no copy was ever asked for. */
function selectPullHead(
  sql: SqlStorage,
  number: number,
): PullHeadRow | undefined {
  return sql
    .exec<PullHeadRow>(
      "SELECT held_oid AS heldOid, bytes, missing_oid AS missingOid, missing, due " +
        "FROM fork_pull_heads WHERE number = ?",
      number,
    )
    .toArray()[0];
}

/** What pull `number`, whose head is at `head` in a fork, has stored of it here. */
function selectHeadCopy(
  sql: SqlStorage,
  number: number,
  head: Repo.Oid,
): Pulls.HeadCopy {
  const row = selectPullHead(sql, number);
  return {
    oid: row?.heldOid ?? null,
    missing:
      row?.missingOid === head
        ? (MISSING.find((m) => m === row.missing) ?? null)
        : null,
  };
}

/** Whether `oid`, and all it reaches, is stored here as pull `number`'s head. */
const holdsHead = (sql: SqlStorage, number: number, oid: Repo.Oid): boolean =>
  selectPullHead(sql, number)?.heldOid === oid;

/** Whether any pull's stored head is `oid`: the same branch can head a pull into each base. */
const holdsAny = (sql: SqlStorage, oid: Repo.Oid): boolean =>
  sql
    .exec("SELECT 1 FROM fork_pull_heads WHERE held_oid = ? LIMIT 1", oid)
    .toArray().length > 0;

/** The pull's copy is due at `due` (null: none queued). */
function setPullHeadDue(
  sql: SqlStorage,
  number: number,
  due: number | null,
): void {
  sql.exec(
    "INSERT INTO fork_pull_heads (number, due) VALUES (?1, ?2) ON CONFLICT (number) DO UPDATE SET due = ?2",
    number,
    due,
  );
}

/** `oid` is stored here as the pull's head, in `bytes` more. */
function setHeld(
  sql: SqlStorage,
  number: number,
  oid: Repo.Oid,
  bytes: number,
): void {
  sql.exec(
    "INSERT INTO fork_pull_heads (number, held_oid, bytes) VALUES (?1, ?2, ?3) ON CONFLICT (number) " +
      "DO UPDATE SET held_oid = ?2, bytes = bytes + ?3, missing_oid = NULL, missing = NULL",
    number,
    oid,
    bytes,
  );
}

/** The pull's head `oid` couldn't be stored, and why: the one held before it stays. */
function setMissing(
  sql: SqlStorage,
  number: number,
  oid: Repo.Oid,
  missing: Pulls.HeadMissing,
): void {
  sql.exec(
    "INSERT INTO fork_pull_heads (number, missing_oid, missing) VALUES (?1, ?2, ?3) " +
      "ON CONFLICT (number) DO UPDATE SET missing_oid = ?2, missing = ?3",
    number,
    oid,
    missing,
  );
}

/** The bytes stored here of pulls whose author couldn't write here. */
const outsideBytes = (sql: SqlStorage): number =>
  sql
    .exec<{ bytes: number }>(
      "SELECT outside_bytes AS bytes FROM fork_pull_copies",
    )
    .one().bytes;

function addOutsideBytes(sql: SqlStorage, bytes: number): void {
  sql.exec(
    "UPDATE fork_pull_copies SET outside_bytes = outside_bytes + ?",
    bytes,
  );
}

/** A removal let go of the pull's commits (PullsSql.letGo): nothing of its head is stored here for it. */
function dropPullHead(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM fork_pull_heads WHERE number = ?", number);
}

export type { ForksCursor as Cursor };
export {
  hearHead,
  dropHeld,
  dropPullHead,
  outsideBytes,
  addOutsideBytes,
  holdsAny,
  holdsHead,
  selectHeadCopy,
  selectPullHead,
  setHeld,
  setMissing,
  setPullHeadDue,
  dropOutgoing,
  hasOutgoing,
  selectOutgoing,
  selectOutgoingBases,
  trackOutgoing,
  forksMigrations as migrations,
  hasFork,
  hold,
  insertFork,
  isHeld,
  markForkGone,
  recountDue,
  selectForkCount,
  selectLiveForks,
  selectOwnForkCount,
  setRecounted,
  letGo,
  parseCursor,
  selectForks,
  selectHeld,
  selectNetwork,
  setNetwork,
};
