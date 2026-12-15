// The tree aspect's DO SQL: TreeChild (the agents this account made) and TreeState (what a
// revocation still owes its listing and its children), one row made by the migration.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/tree/0001-initial.sql";

/** The tree aspect's migrations, spread into the Domain's list. Append only. */
const treeMigrations: readonly Migration[] = [
  { aspect: "tree", version: 1, name: "initial", sql: migration0001 },
];

const STATE_COLUMNS =
  "listedDirty, markAt, cascadeAt, after, gen, reached, queued, attempt";

/** TreeState as stored. */
type StateRow = {
  listedDirty: number;
  markAt: number;
  cascadeAt: number | null;
  after: number;
  gen: number;
  reached: number;
  queued: number;
  attempt: number;
};

/** What a revocation still owes, here. */
interface TreeState {
  /** The listing is still to be told the mark as of `markAt`. */
  readonly listedDirty: boolean;
  readonly markAt: number;
  /** A cascade through the children, since when; null when none runs. */
  readonly cascadeAt: number | null;
  readonly after: number;
  readonly gen: number;
  readonly reached: number;
  readonly queued: boolean;
  readonly attempt: number;
}

function fromRow(row: StateRow): TreeState {
  return {
    listedDirty: row.listedDirty === 1,
    markAt: row.markAt,
    cascadeAt: row.cascadeAt,
    after: row.after,
    gen: row.gen,
    reached: row.reached,
    queued: row.queued === 1,
    attempt: row.attempt,
  };
}

function selectState(sql: SqlStorage): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "SELECT " + STATE_COLUMNS + " FROM TreeState WHERE id = 1",
      )
      .one(),
  );
}

/** The listing is to be told the account's mark as of `at`. */
function markListed(sql: SqlStorage, at: number): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET listedDirty = 1, markAt = ? WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        at,
      )
      .one(),
  );
}

/** The listing was told the mark as of `at`: clean, unless a newer mark came meanwhile. */
function clearListed(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE TreeState SET listedDirty = 0 WHERE id = 1 AND markAt = ? RETURNING id",
      at,
    )
    .toArray();
}

/** A cascade starts at `at`, from the first child, unless one runs already. */
function startCascade(sql: SqlStorage, at: number): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET cascadeAt = coalesce(cascadeAt, ?), " +
          "after = CASE WHEN cascadeAt IS NULL THEN 0 ELSE after END, " +
          "reached = CASE WHEN cascadeAt IS NULL THEN 0 ELSE reached END " +
          "WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        at,
      )
      .one(),
  );
}

/** A child joined at `childId` while a cascade runs: the cursor goes back before it. */
function rewindCascade(sql: SqlStorage, childId: number): void {
  sql
    .exec(
      "UPDATE TreeState SET after = min(after, ?), gen = gen + 1 WHERE id = 1 AND cascadeAt IS NOT NULL RETURNING id",
      childId - 1,
    )
    .toArray();
}

/**
 * A page of the cascade done: the cursor at `after` unless a child joined meanwhile (`gen` moved,
 * and the rewound cursor wins), `reached` more revoked; the cascade ends when no child is past it.
 */
function advanceCascade(
  sql: SqlStorage,
  page: {
    readonly after: number;
    readonly gen: number;
    readonly reached: number;
  },
): TreeState {
  const state = selectState(sql);
  const after =
    state.gen === page.gen ? page.after : Math.min(page.after, state.after);
  const more =
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET after = ?, reached = reached + ?, " +
          "cascadeAt = CASE WHEN ? THEN cascadeAt ELSE NULL END WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        after,
        page.reached,
        more ? 1 : 0,
      )
      .one(),
  );
}

/** Whether a tree/step message is queued: set it, and the failures in a row before the next. */
function setQueued(sql: SqlStorage, queued: boolean, attempt: number): void {
  sql
    .exec(
      "UPDATE TreeState SET queued = ?, attempt = ? WHERE id = 1 RETURNING id",
      queued ? 1 : 0,
      attempt,
    )
    .toArray();
}

/** Record a child; whether it's new here. */
function insertChild(sql: SqlStorage, childId: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TreeChild (childId, addedAt) VALUES (?, ?) ON CONFLICT (childId) DO NOTHING RETURNING childId",
        childId,
        at,
      )
      .toArray().length > 0
  );
}

/** Drop a child; whether it was here. */
function deleteChild(sql: SqlStorage, childId: number): boolean {
  return (
    sql
      .exec(
        "DELETE FROM TreeChild WHERE childId = ? RETURNING childId",
        childId,
      )
      .toArray().length > 0
  );
}

/** The children past `after`, by id, at most `limit`. */
function pageChildren(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ childId: number }>(
      "SELECT childId FROM TreeChild WHERE childId > ? ORDER BY childId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.childId);
}

export type { TreeState as State };
export {
  treeMigrations as migrations,
  advanceCascade,
  clearListed,
  deleteChild,
  insertChild,
  markListed,
  pageChildren,
  rewindCascade,
  selectState,
  setQueued,
  startCascade,
};
