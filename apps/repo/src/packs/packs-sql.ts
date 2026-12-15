// The pack aspect's tables (migrations/packs): packs, pack_garbage, receives and pack_work. Every
// write here runs inside the caller's transactionSync (a commit, an expiry), never on its own.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/packs/0001-packs.sql";

const packsMigrations: readonly Migration[] = [
  { aspect: "packs", version: 1, name: "packs", sql: migration0001 },
];

/** A pack's cut: the commits it starts from and the tips it reaches (the stream plan's). */
interface PackCut {
  readonly bottom: readonly string[];
  readonly heads: readonly string[];
}

/** A live pack, as the plans read it. */
interface PackVal {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  readonly cut: PackCut | null;
  /** A repack's inputs; null for a pack a push stored. */
  readonly merged: readonly string[] | null;
}

/** A pack to record. */
interface PackDef {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  /** Who stored it: the pusher's login, or repo's own work. */
  readonly agent: string;
  readonly cut: PackCut | null;
  readonly merged: readonly string[] | null;
}

/** A push between start and commit. */
interface ReceiveVal {
  readonly id: string;
  readonly packKey: string;
  readonly reservation: string;
  readonly exp: number;
}

type PackRow = {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  readonly bottom: string | null;
  readonly heads: string | null;
  readonly merged: string | null;
};

type ReceiveRow = {
  readonly id: string;
  readonly pack_key: string;
  readonly reservation: string;
  readonly exp: number;
};

const split = (s: string): string[] => (s === "" ? [] : s.split(","));

function fromPackRow(r: PackRow): PackVal {
  return {
    key: r.key,
    objects: r.objects,
    bytes: r.bytes,
    duplicates: r.duplicates,
    cut:
      r.bottom === null || r.heads === null
        ? null
        : { bottom: split(r.bottom), heads: split(r.heads) },
    merged: r.merged === null ? null : split(r.merged),
  };
}

/** The live packs, oldest first. */
function selectPacks(sql: SqlStorage): PackVal[] {
  return sql
    .exec<PackRow>(
      "SELECT key, objects, bytes, duplicates, bottom, heads, merged FROM packs ORDER BY seq",
    )
    .toArray()
    .map(fromPackRow);
}

/**
 * Record a pack a push stored. `known`: the packs the engine checked it against (its answer's
 * `used`). A pack recorded since, other than a repack whose inputs were all checked, may share
 * objects with this one, so it's counted as having duplicates (the gateway's insertPack). A cut is
 * kept only for a pack with none.
 */
function insertPack(
  sql: SqlStorage,
  pack: PackDef,
  known: readonly string[] | null,
  now: number,
): void {
  let duplicates = pack.duplicates;
  if (known !== null) {
    const seen = new Set(known);
    const others = sql
      .exec<{ key: string; merged: string | null }>(
        "SELECT key, merged FROM packs",
      )
      .toArray();
    if (
      others.some(
        (p) =>
          !seen.has(p.key) &&
          (p.merged === null || !split(p.merged).every((k) => seen.has(k))),
      )
    )
      duplicates = Math.max(duplicates, 1);
  }
  const cut = duplicates === 0 ? pack.cut : null;
  sql.exec(
    "INSERT INTO packs (key, objects, bytes, duplicates, agent, at, bottom, heads, merged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    pack.key,
    pack.objects,
    pack.bytes,
    duplicates,
    pack.agent,
    now,
    cut === null ? null : cut.bottom.join(","),
    cut === null ? null : cut.heads.join(","),
    pack.merged === null ? null : pack.merged.join(","),
  );
}

/** A pack no ref needs: collect deletes it after the grace. */
function insertGarbage(
  sql: SqlStorage,
  key: string,
  reason: string,
  now: number,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO pack_garbage (key, at, reason) VALUES (?, ?, ?)",
    key,
    now,
    reason,
  );
}

function insertReceive(sql: SqlStorage, r: ReceiveVal): void {
  sql.exec(
    "INSERT INTO receives (id, pack_key, reservation, exp) VALUES (?, ?, ?, ?)",
    r.id,
    r.packKey,
    r.reservation,
    r.exp,
  );
}

/** Take the receive `id` out: what start recorded, or undefined when it's gone (committed or expired). */
function takeReceive(sql: SqlStorage, id: string): ReceiveVal | undefined {
  const [row] = sql
    .exec<ReceiveRow>(
      "DELETE FROM receives WHERE id = ? RETURNING id, pack_key, reservation, exp",
      id,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        id: row.id,
        packKey: row.pack_key,
        reservation: row.reservation,
        exp: row.exp,
      };
}

/** The keys every grant must name in `forget` until the engine echoes them. */
function selectForget(sql: SqlStorage): string[] {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'forget'",
    )
    .toArray();
  if (row?.cursor === null || row?.cursor === undefined) return [];
  const keys: unknown = JSON.parse(row.cursor);
  return Array.isArray(keys) && keys.every((k) => typeof k === "string")
    ? keys
    : [];
}

/** Drop the keys the engine said it has forgotten from the forget list. */
function dropForgotten(sql: SqlStorage, forgotten: readonly string[]): void {
  if (forgotten.length === 0) return;
  const gone = new Set(forgotten);
  const left = selectForget(sql).filter((k) => !gone.has(k));
  if (left.length === 0)
    sql.exec("DELETE FROM pack_work WHERE name = 'forget'");
  else
    sql.exec(
      "UPDATE pack_work SET cursor = ? WHERE name = 'forget'",
      JSON.stringify(left),
    );
}

/** Whether a purge has deleted every object stored under the repository's prefix. */
function selectPurged(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM pack_work WHERE name = 'purge' AND cursor = 'done'")
      .toArray().length > 0
  );
}

/** A purge's objects are all deleted. */
function markPurged(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('purge', NULL, 'done')",
  );
}

export type {
  PackCut as Cut,
  PackDef as Def,
  PackVal as Val,
  ReceiveVal as Receive,
};
export {
  packsMigrations as migrations,
  selectPacks as select,
  insertPack as insert,
  insertGarbage,
  insertReceive,
  takeReceive,
  selectForget,
  dropForgotten,
  selectPurged,
  markPurged,
};
