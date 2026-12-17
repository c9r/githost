// The facts aspect's DO SQL: facts_out (what changed since it was written) and facts_state (the
// recorded store, the queued mark and the backfill's cursor), one row made by the migration.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/tenant-facts/0001-outbox.sql";
import migration0002 from "../../../migrations/tenant-facts/0002-entry.sql";

/** The facts aspect's migrations, spread into the Domain's list. Append only. */
const factsMigrations: readonly Migration[] = [
  { aspect: "tenant-facts", version: 1, name: "outbox", sql: migration0001 },
  { aspect: "tenant-facts", version: 2, name: "entry", sql: migration0002 },
];

/** A repository whose facts changed, at its stream version; rewrite 1 when its row is to be written afresh. */
type FactsChange = {
  readonly repoId: number;
  readonly version: number;
  readonly rewrite: number;
};

/** Where the writer stands. */
type FactsState = {
  readonly store: number | null;
  readonly queued: boolean;
  readonly backfillAfter: number | null;
};

/** The repository changed at `version`: kept at the newest. */
function markChanged(sql: SqlStorage, repoId: number, version: number): void {
  sql
    .exec(
      "INSERT INTO facts_out (repo_id, version) VALUES (?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version) RETURNING repo_id",
      repoId,
      version,
    )
    .toArray();
}

/**
 * Every repository `ownerId` owns here, to be written afresh at its stream version: its owner's
 * login changed, or the owner arrived after it. One statement over the Tenant's own tables; reads
 * ingest's streams for each version, epoch × `epochShift` + seq, as markChanged's callers make it.
 * How many.
 */
function markOwned(
  sql: SqlStorage,
  ownerId: number,
  epochShift: number,
): number {
  return sql
    .exec(
      "INSERT INTO facts_out (repo_id, version, rewrite) " +
        "SELECT r.repo_id, coalesce(s.epoch, 0) * ? + coalesce(s.acked_seq, 0), 1 " +
        "FROM repos AS r LEFT JOIN streams AS s ON s.kind = 'repo' AND s.id = r.repo_id " +
        "WHERE r.owner_id = ? " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version), rewrite = 1 " +
        "RETURNING repo_id",
      epochShift,
      ownerId,
    )
    .toArray().length;
}

/** The repository to be written afresh at `version` (the backfill: what a store holds may be older). */
function markRewrite(sql: SqlStorage, repoId: number, version: number): void {
  sql
    .exec(
      "INSERT INTO facts_out (repo_id, version, rewrite) VALUES (?, ?, 1) " +
        "ON CONFLICT (repo_id) DO UPDATE SET version = max(version, excluded.version), rewrite = 1 " +
        "RETURNING repo_id",
      repoId,
      version,
    )
    .toArray();
}

/** The first `limit` changes, by repository. */
function pageChanged(sql: SqlStorage, limit: number): FactsChange[] {
  return sql
    .exec<FactsChange>(
      "SELECT repo_id AS repoId, version, rewrite FROM facts_out ORDER BY repo_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** Written: each change goes unless a newer one, or a rewrite, came meanwhile. */
function clearChanged(sql: SqlStorage, written: readonly FactsChange[]): void {
  if (written.length === 0) return;
  sql
    .exec(
      "DELETE FROM facts_out WHERE repo_id IN (SELECT c.value->>0 FROM json_each(?) c " +
        "WHERE c.value->>1 >= facts_out.version AND c.value->>2 >= facts_out.rewrite) RETURNING repo_id",
      JSON.stringify(written.map((c) => [c.repoId, c.version, c.rewrite])),
    )
    .toArray();
}

function selectState(sql: SqlStorage): FactsState {
  const row = sql
    .exec<{
      store: number | null;
      queued: number;
      backfillAfter: number | null;
    }>(
      "SELECT store, queued, backfill_after AS backfillAfter FROM facts_state WHERE id = 1",
    )
    .one();
  return {
    store: row.store,
    queued: row.queued === 1,
    backfillAfter: row.backfillAfter,
  };
}

/** The store this Tenant writes from now on, with the backfill started from the first repository. */
function recordStore(sql: SqlStorage, store: number): void {
  sql
    .exec(
      "UPDATE facts_state SET store = ?, backfill_after = 0 WHERE id = 1 AND store IS NULL RETURNING id",
      store,
    )
    .toArray();
}

function setQueued(sql: SqlStorage, queued: boolean): void {
  sql
    .exec(
      "UPDATE facts_state SET queued = ? WHERE id = 1 RETURNING id",
      queued ? 1 : 0,
    )
    .toArray();
}

/** The backfill's cursor: past `after`, or done (null). */
function setBackfill(sql: SqlStorage, after: number | null): void {
  sql
    .exec(
      "UPDATE facts_state SET backfill_after = ? WHERE id = 1 RETURNING id",
      after,
    )
    .toArray();
}

/** The Tenant's repositories after `after`, by id: the backfill's page. */
function repoIdsAfter(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

export type { FactsChange as Change, FactsState as State };
export {
  factsMigrations as migrations,
  clearChanged,
  markChanged,
  markOwned,
  markRewrite,
  pageChanged,
  recordStore,
  repoIdsAfter,
  selectState,
  setBackfill,
  setQueued,
};
