// The forks aspect's tables (migrations/forks): fork_network (one row), forks, fork_outgoing, and
// fork_pull_heads, the heads of fork pulls stored here. Every read is one row, or one keyset page.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/forks/0001-forks.sql";
import migration0002 from "../../migrations/forks/0002-outgoing.sql";
import migration0003 from "../../migrations/forks/0003-pull-heads.sql";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";

const forksMigrations: readonly Migration[] = [
  { aspect: "forks", version: 1, name: "forks", sql: migration0001 },
  { aspect: "forks", version: 2, name: "outgoing", sql: migration0002 },
  { aspect: "forks", version: 3, name: "pull-heads", sql: migration0003 },
];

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

function insertFork(sql: SqlStorage, fork: Forks.Val): void {
  sql.exec(
    "INSERT OR IGNORE INTO forks (repo_id, owner_id, name, visibility, created_at) VALUES (?, ?, ?, ?, ?)",
    fork.repoId,
    fork.ownerId,
    fork.name,
    fork.visibility,
    fork.createdAt,
  );
}

const hasFork = (sql: SqlStorage, repoId: number): boolean =>
  sql.exec("SELECT 1 FROM forks WHERE repo_id = ?", repoId).toArray().length >
  0;

/** Where a list page starts: before this (createdAt, repoId), newest first. */
interface ForksCursor {
  readonly createdAt: number;
  readonly repoId: number;
}

/**
 * A page of forks the caller may see (public, or owned by `viewer`), newest first, before `before`.
 * Reads at most `limit` + 1 rows past the cursor that it shows, and stops scanning at `scan` rows,
 * so a run of private forks costs a bounded scan: `next` then resumes after the last row scanned.
 */
function selectForks(
  sql: SqlStorage,
  viewer: number | null,
  before: ForksCursor | null,
  limit: number,
): Forks.List {
  const scan = limit * 4;
  const rows = sql
    .exec<{
      repoId: number;
      ownerId: number;
      name: string;
      visibility: Repo.Visibility;
      createdAt: number;
    }>(
      "SELECT repo_id AS repoId, owner_id AS ownerId, name, visibility, created_at AS createdAt FROM forks " +
        "WHERE (created_at, repo_id) < (?, ?) ORDER BY created_at DESC, repo_id DESC LIMIT ?",
      before?.createdAt ?? Number.MAX_SAFE_INTEGER,
      before?.repoId ?? Number.MAX_SAFE_INTEGER,
      scan,
    )
    .toArray();
  const forks: Forks.Val[] = [];
  let last: ForksCursor | null = null;
  for (const r of rows) {
    if (forks.length === limit) break;
    last = { createdAt: r.createdAt, repoId: r.repoId };
    if (r.visibility === "public" || r.ownerId === viewer) forks.push(r);
  }
  const more = rows.length === scan || forks.length === limit;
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
  "over-limit",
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
    "UPDATE fork_pull_heads SET missing_oid = ?, missing = ? WHERE number = ?",
    oid,
    missing,
    number,
  );
}

/**
 * What the stored heads keep reachable (reclaim's roots, packs/reclaim-ops.ts): a pull's last stored
 * head, until the transaction that lists the next one's pack. That pack leaves out what this reaches.
 */
const ROOTS: readonly string[] = [
  "SELECT rowid AS k, held_oid AS oid FROM fork_pull_heads WHERE held_oid IS NOT NULL",
];

export type { ForksCursor as Cursor };
export {
  ROOTS,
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
  insertFork,
  parseCursor,
  selectForks,
  selectNetwork,
  setNetwork,
};
