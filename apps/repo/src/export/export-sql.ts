// The export aspect's tables (migrations/export) and its snapshot, ported from main's
// apps/gateway/src/repo/export.ts. One snapshot is open at a time; a new one replaces it.
//
// The moment: in one transaction, each exported table's highest rowid is recorded and triggers are
// installed, so from then on the first change to a row that existed (an update, a delete, or an
// insert that a REPLACE or upsert turns into one) first saves the row as it was into
// `_x_o_<table>`. A page is the live rows up to that rowid, each replaced by its saved copy if it
// has one. Later inserts get higher rowids (SQLite gives max + 1, and AUTOINCREMENT never reuses),
// so paging up to the moment leaves them out. Storage grows only by the rows changed meanwhile.
//
// A table WITHOUT ROWID has nothing to bound the moment by, so it's copied whole into
// `_x_c_<table>` at the start; those are the small link tables (labels on issues, reviewers, …).
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import {
  appliedMigrations,
  hasTable,
  type Migration,
} from "@githost/lib/migrate";
import migration0001 from "../../migrations/export/0001-exports.sql";
import { EMPTIED, EXPORTED, NOT_EXPORTED } from "./export-tables.ts";
import { GHOST_ID } from "./restore-remap.ts";
import {
  PAGE_BYTES,
  PAGE_ROWS,
  PEOPLE,
  SEQUENCES,
  type IdKind,
  type Page,
  type Snapshot,
  type Table,
} from "./export.ts";

const exportMigrations: readonly Migration[] = [
  { aspect: "export", version: 1, name: "exports", sql: migration0001 },
];

/** A name quoted for SQL. */
const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** Where a rowid table's changed rows are saved as they were at the moment. */
const saved = (t: string): string => `_x_o_${t}`;
/** Where a table without rowids is copied at the moment. */
const copied = (t: string): string => `_x_c_${t}`;

interface UserTable {
  readonly name: string;
  readonly withoutRowid: boolean;
  /** A virtual table (a search index), or one of those SQLite keeps it in. */
  readonly virtual: boolean;
}

/** The Domain's own tables: not SQLite's, Cloudflare's, the migrations' or a snapshot's (`_…`). */
function userTables(sql: SqlStorage): UserTable[] {
  const all = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray();
  const indexes = all
    .filter((t) => /^create\s+virtual/i.test(t.sql))
    .map((t) => t.name);
  return all.map((t) => ({
    name: t.name,
    withoutRowid: /without\s+rowid/i.test(t.sql),
    virtual: indexes.some((v) => t.name === v || t.name.startsWith(v + "_")),
  }));
}

/** What a snapshot holds of one kind of object: each exported table's id columns, and why the rest stay. */
interface Classes {
  readonly exported: Readonly<Record<string, Readonly<Record<string, IdKind>>>>;
  readonly notExported: Readonly<Record<string, string>>;
  /** Queries for the account ids its rows hold elsewhere than in an id column (in JSON), one column each. */
  readonly peopleIn?: readonly string[];
}

/** The repository's (export-tables.ts); a Project's are its own (projects/projects-export.ts). */
const REPOSITORY: Classes = { exported: EXPORTED, notExported: NOT_EXPORTED };

/** The tables the Domain has that the classification names neither way (export-tables.ts). */
function unclassified(sql: SqlStorage, classes = REPOSITORY): string[] {
  return userTables(sql)
    .map((t) => t.name)
    .filter((t) => !(t in classes.exported) && !(t in classes.notExported));
}

function columnsOf(sql: SqlStorage, t: string): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t)
    .toArray()
    .map((c) => c.name);
}

/**
 * Drop the snapshot, if any: its triggers on the live tables, its saved rows, copies and pins. A
 * pinned pack that's garbage starts its collection grace now, at the unpin, not from when it became
 * garbage: a download of it the client began before its hold ran out has the grace to finish
 * (rev-wire), where a pack garbage for hours would otherwise be deleted mid-stream.
 */
function drop(sql: SqlStorage): void {
  if (hasTable(sql, "pack_garbage"))
    sql.exec(
      "UPDATE pack_garbage SET at = ?1 WHERE at < ?1 AND key IN (SELECT key FROM export_pins)",
      Date.now(),
    );
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
    )
    .toArray())
    sql.exec(`DROP TRIGGER ${q(t.name)}`);
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
    )
    .toArray())
    sql.exec(`DROP TABLE ${q(t.name)}`);
  sql.exec("DELETE FROM exports");
  sql.exec("DELETE FROM export_pins");
  sql.exec("DELETE FROM export_people");
}

/**
 * SQL matching the rows of `t` that a new row (NEW) would collide with on its primary key or a
 * unique index: the rows a REPLACE deletes without firing delete triggers. "0" when none.
 */
function collisions(sql: SqlStorage, t: string): string {
  const keys: (string | null)[][] = [];
  const pk = sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk",
      t,
    )
    .toArray()
    .map((c) => c.name);
  if (pk.length > 0) keys.push(pk);
  for (const ix of sql
    .exec<{ name: string }>(
      "SELECT name FROM pragma_index_list(?) WHERE \"unique\" = 1 AND origin != 'pk'",
      t,
    )
    .toArray())
    // An index column's name is null where it indexes an expression: NEW can't be matched on it.
    keys.push(
      sql
        .exec<{ name: string | null }>(
          "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
          ix.name,
        )
        .toArray()
        .map((c) => c.name),
    );
  const usable = keys.filter(
    (k): k is string[] => k.length > 0 && k.every((c) => c !== null),
  );
  return usable.length > 0
    ? usable
        .map(
          (k) =>
            "(" + k.map((c) => `${q(c)} = NEW.${q(c)}`).join(" AND ") + ")",
        )
        .join(" OR ")
    : "0";
}

/**
 * Before any change to a row that existed at the moment (rowid <= top), save it once. "Once" is the
 * save's own WHERE, never OR IGNORE: SQLite lets the outer statement's conflict policy override a
 * trigger's, so under an upsert an OR IGNORE save failed the change on the saved table's unique
 * _rowid_ (main's lesson: a one-row table's every upsert failed while an export was open).
 */
function installTriggers(
  sql: SqlStorage,
  t: string,
  top: number,
  columns: readonly string[],
): void {
  // Its columns by name, never `*`: a migration that adds a column leaves the trigger, and the
  // snapshot, working (a `*` copy would be a column short and fail every UPDATE).
  const cols = columns.map(q).join(", ");
  const save = (where: string): string =>
    `INSERT INTO ${q(saved(t))} (_rowid_, ${cols}) SELECT rowid, ${cols} FROM ${q(t)} WHERE rowid <= ${String(top)} AND (${where}) AND rowid NOT IN (SELECT _rowid_ FROM ${q(saved(t))});`;
  const hit = collisions(sql, t);
  sql.exec(
    `CREATE TRIGGER ${q(`_x_u_${t}`)} BEFORE UPDATE ON ${q(t)} BEGIN ${save(`rowid = OLD.rowid OR ${hit}`)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_d_${t}`)} BEFORE DELETE ON ${q(t)} WHEN OLD.rowid <= ${String(top)} BEGIN ${save("rowid = OLD.rowid")} END`,
  );
  if (hit !== "0")
    sql.exec(
      `CREATE TRIGGER ${q(`_x_i_${t}`)} BEFORE INSERT ON ${q(t)} BEGIN ${save(hit)} END`,
    );
}

/** Where a snapshot's table stands: its moment's highest rowid, or "copied" for a whole copy. */
type Top = number | "copied";

/**
 * Snapshot every exported table and say what's in it. The caller's transaction; replaces any
 * snapshot open. One table the classification doesn't name mustn't cost the repository its whole
 * backup, so it's said and the rest go on. `carry`, for the operator's copy of everything: its rows
 * go along, marked `unknown`. Without it, for a repository's admin, it's left out: nobody has judged
 * whether its rows may be handed out. A virtual one is always left out: it takes no triggers.
 * export.test.ts holds that no migration makes a table the classification doesn't name.
 */
function snapshot(
  sql: SqlStorage,
  carry: boolean,
  classes = REPOSITORY,
): {
  tables: Table[];
  tops: Record<string, Top>;
  unlisted: Record<string, number>;
} {
  drop(sql);
  const unnamed = new Set(unclassified(sql, classes));
  const unlisted: Record<string, number> = {};
  const tables: Table[] = [];
  const tops: Record<string, Top> = {};
  for (const t of userTables(sql)) {
    const unknown = unnamed.has(t.name);
    if (unknown && (!carry || t.virtual)) {
      unlisted[t.name] = sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(t.name)}`)
        .one().n;
      continue;
    }
    const named = unknown ? {} : classes.exported[t.name];
    if (named === undefined) continue;
    const columns = columnsOf(sql, t.name);
    // Only the id columns the table has: reading one it lacks fails the export. Those are said.
    const missing = Object.keys(named).filter((c) => !columns.includes(c));
    if (missing.length > 0)
      console.warn(
        `export: ${t.name} lacks id columns export-tables.ts names: ${missing.join(", ")}`,
      );
    const ids = Object.fromEntries(
      Object.entries(named).filter(([c]) => columns.includes(c)),
    );
    let rows: number;
    if (t.withoutRowid) {
      sql.exec(
        `CREATE TABLE ${q(copied(t.name))} AS SELECT * FROM ${q(t.name)}`,
      );
      tops[t.name] = "copied";
      rows = sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(copied(t.name))}`)
        .one().n;
    } else {
      const at = sql
        .exec<{ top: number | null; n: number }>(
          `SELECT max(rowid) AS top, COUNT(*) AS n FROM ${q(t.name)}`,
        )
        .one();
      const top = at.top ?? 0;
      tops[t.name] = top;
      rows = at.n;
      sql.exec(
        `CREATE TABLE ${q(saved(t.name))} AS SELECT rowid AS _rowid_, * FROM ${q(t.name)} WHERE 0`,
      );
      sql.exec(
        `CREATE UNIQUE INDEX ${q(`_x_ix_${t.name}`)} ON ${q(saved(t.name))} (_rowid_)`,
      );
      installTriggers(sql, t.name, top, columns);
    }
    // Who the rows name, as they are now: the moment. Only ids above 0, the ones an account can
    // have: not the ghost (GHOST_ID, 0), whom an earlier restore made of a login it didn't have,
    // nor anything below it. Counted, either was a row the pages, which start after 0, never served:
    // "people: N-1 rows read, the snapshot has N" (githost/plain-actions, 2026-12-17: 2 of 3). An
    // id at or below 0 restores to the ghost anyway (restore maps an id that isn't in people to it).
    for (const [column, kind] of Object.entries(ids)) {
      if (kind !== "account") continue;
      sql.exec(
        `INSERT OR IGNORE INTO export_people (account_id) SELECT DISTINCT ${q(column)} FROM ${q(t.name)} WHERE ${q(column)} > ?`,
        GHOST_ID,
      );
      // Which table writes such an id: nothing should but a restore's ghost, so say so.
      const odd = sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${q(t.name)} WHERE ${q(column)} IS NOT NULL AND ${q(column)} <> ? AND NOT (${q(column)} > ?)`,
          GHOST_ID,
          GHOST_ID,
        )
        .one().n;
      if (odd > 0)
        console.warn(
          `export: ${t.name}.${column} has ${String(odd)} rows naming no account (an id at or below 0); people leaves them out`,
        );
    }
    tables.push({
      name: t.name,
      columns,
      rows,
      ids,
      ...(unknown ? { unknown } : {}),
      ...(missing.length > 0 ? { missing_ids: missing } : {}),
    });
  }
  for (const ids of classes.peopleIn ?? [])
    sql.exec(
      `INSERT OR IGNORE INTO export_people (account_id) SELECT id FROM (SELECT id FROM (${ids})) WHERE id > ?`,
      GHOST_ID,
    );
  // AUTOINCREMENT counters: a restored repository mustn't reuse an id the export had used.
  sql.exec(
    `CREATE TABLE ${q(copied(SEQUENCES))} AS SELECT name, seq FROM sqlite_sequence`,
  );
  tops[SEQUENCES] = "copied";
  tables.push({
    name: SEQUENCES,
    columns: ["name", "seq"],
    rows: sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(copied(SEQUENCES))}`)
      .one().n,
    ids: {},
  });
  // Who the rows name, first: a restore resolves them before it stages a row.
  tables.unshift({
    name: PEOPLE,
    columns: ["id", "login"],
    rows: sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM export_people")
      .one().n,
    ids: { id: "account" },
  });
  if (unnamed.size > 0)
    console.warn(
      "export: tables export-tables.ts doesn't name: " +
        JSON.stringify({
          carried: tables.filter((t) => t.unknown).map((t) => t.name),
          leftOut: unlisted,
        }),
    );
  return { tables, tops, unlisted };
}

/** Record the snapshot's manifest and moment, and pin its packs (`r2` keys) against collection. */
function insertExport(
  sql: SqlStorage,
  m: Snapshot,
  tops: Readonly<Record<string, Top>>,
  until: number,
): void {
  sql.exec(
    "INSERT INTO exports (export_id, manifest, tops, until) VALUES (?, ?, ?, ?)",
    m.id,
    JSON.stringify(m),
    JSON.stringify(tops),
    until,
  );
  for (const p of m.packs)
    sql.exec("INSERT OR IGNORE INTO export_pins (key) VALUES (?)", p.r2);
}

/** Hold the export `id` until `until`, if it's open and held for less. */
function holdExport(sql: SqlStorage, id: string, until: number): void {
  sql.exec(
    "UPDATE exports SET until = ? WHERE export_id = ? AND until < ?",
    until,
    id,
    until,
  );
}

interface OpenExport {
  readonly manifest: Snapshot;
  readonly tops: Readonly<Record<string, Top>>;
  readonly until: number;
}

/** The open snapshot, if `id` names it. */
function selectExport(sql: SqlStorage, id: string): OpenExport | undefined {
  const [row] = sql
    .exec<{ manifest: string; tops: string; until: number }>(
      "SELECT manifest, tops, until FROM exports WHERE export_id = ?",
      id,
    )
    .toArray();
  if (row === undefined) return undefined;
  const manifest: unknown = JSON.parse(row.manifest);
  const tops: unknown = JSON.parse(row.tops);
  // Written by insertExport from these types: anything else is a broken row, and no export.
  if (!isSnapshot(manifest) || !isTops(tops)) return undefined;
  return { manifest, tops, until: row.until };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A manifest as insertExport wrote it: its id, format, tables and packs are what's read back. */
function isSnapshot(v: unknown): v is Snapshot {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.format === "number" &&
    Array.isArray(v.migrations) &&
    Array.isArray(v.tables) &&
    v.tables.every(
      (t: unknown) =>
        isObject(t) &&
        typeof t.name === "string" &&
        Array.isArray(t.columns) &&
        isObject(t.ids),
    ) &&
    Array.isArray(v.packs) &&
    Array.isArray(v.prefixes)
  );
}

function isTops(v: unknown): v is Record<string, Top> {
  return (
    isObject(v) &&
    Object.values(v).every((t) => typeof t === "number" || t === "copied")
  );
}

/** Whether the migrations applied now are still those the snapshot was taken under. */
function sameMigrations(sql: SqlStorage, m: Snapshot): boolean {
  return [...appliedMigrations(sql)].sort().join() === m.migrations.join();
}

const SNAPSHOT_TRIGGERS =
  "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'";

/** Whether any snapshot trigger is there; with `legacy`, only one that copies `SELECT rowid, *`. */
function hasTriggers(sql: SqlStorage, legacy: boolean): boolean {
  return sql
    .exec<{ name: string; sql: string }>(SNAPSHOT_TRIGGERS)
    .toArray()
    .some((t) => !legacy || t.sql.includes("SELECT rowid, *"));
}

/** Whether a snapshot is open, or its triggers are left on the live tables. */
function hasSnapshot(sql: SqlStorage): boolean {
  if (!hasTable(sql, "exports")) return false;
  return (
    sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM exports").one().n > 0 ||
    hasTriggers(sql, false)
  );
}

/**
 * Before migrating: drop a snapshot whose triggers copy `SELECT rowid, *` (taken by code before
 * they named their columns), and say whether one was dropped. Under those, a migration that adds a
 * column and fills it fires the trigger a column short and throws on every wake (githost.ai,
 * 2026-12-16). A snapshot with named columns stays: migrate tries the migrations under it.
 */
function dropBeforeMigrating(sql: SqlStorage): boolean {
  if (!hasTable(sql, "exports") || !hasTriggers(sql, true)) return false;
  drop(sql);
  return true;
}

/**
 * After migrating: keep the open snapshot if the migrations left it whole, else drop it, and say
 * which ("unchanged" when there was nothing to look at). Whole means every table it holds is still
 * there with the columns it was taken with and the triggers it was given, and its saved rows' and
 * copies' tables are too. A column renamed or dropped, or a table rebuilt (which drops its
 * triggers), is not. A kept snapshot's triggers are put back
 * from its manifest, so a unique index a migration added is one a REPLACE's deleted row is saved
 * for, and a trigger a rebuilt table lost comes back only if its table is still whole. Triggers
 * with no export row are a snapshot whose row is gone: dropped too.
 */
function keepAfterMigrating(sql: SqlStorage): "unchanged" | "kept" | "dropped" {
  if (!hasTable(sql, "exports")) return "unchanged";
  const rows = sql
    .exec<{ export_id: string }>("SELECT export_id FROM exports")
    .toArray();
  const open =
    rows.length === 1 ? selectExport(sql, rows[0]?.export_id ?? "") : undefined;
  if (open === undefined) {
    if (rows.length === 0 && !hasTriggers(sql, false)) return "unchanged";
    drop(sql);
    return "dropped";
  }
  if (sameMigrations(sql, open.manifest) && !hasTriggers(sql, true))
    return "unchanged";
  // A table rebuilt (SQLite's recipe for what ALTER can't do: copy into a new table, drop, rename)
  // may have renumbered its rowids, so the moment's top and saved rows name other rows (rev-wire).
  // Dropping it took its triggers with it, so a held table without them isn't whole, even one
  // rebuilt with its rowids kept: a lost snapshot, never a wrong one.
  // By the table each is on, not its name alone: a table renamed away keeps its triggers' names
  // (rev-wire), so `t_old` left behind would otherwise pass for `t`.
  const triggers = new Set(
    sql
      .exec<{ name: string; tbl_name: string }>(
        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((t) => t.tbl_name + "\u0000" + t.name),
  );
  const whole = open.manifest.tables.every((t) => {
    const top = open.tops[t.name];
    if (top === undefined) return true; // people: the export's own, not a table's
    if (top === "copied") return hasTable(sql, copied(t.name));
    const live = new Set(columnsOf(sql, t.name));
    return (
      hasTable(sql, saved(t.name)) &&
      t.columns.every((c) => live.has(c)) &&
      triggers.has(`${t.name}\u0000_x_u_${t.name}`) &&
      triggers.has(`${t.name}\u0000_x_d_${t.name}`)
    );
  });
  if (!whole) {
    drop(sql);
    return "dropped";
  }
  for (const t of sql
    .exec<{ name: string; sql: string }>(SNAPSHOT_TRIGGERS)
    .toArray())
    sql.exec(`DROP TRIGGER ${q(t.name)}`);
  for (const t of open.manifest.tables) {
    const top = open.tops[t.name];
    if (typeof top === "number") installTriggers(sql, t.name, top, t.columns);
  }
  return "kept";
}

/** A value as JSON: a blob as {"$base64"}. */
function encode(v: SqlStorageValue | undefined): unknown {
  if (v instanceof ArrayBuffer) {
    const b = new Uint8Array(v);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000)
      s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { $base64: btoa(s) };
  }
  return v ?? null;
}

/**
 * The moment's rows of `t` after `after`: for a rowid table, the live rows up to the moment, each
 * replaced by its saved copy if it changed since; for a copy, its own rows. At most PAGE_ROWS rows
 * and PAGE_BYTES of JSON.
 *
 * The first page (`after` 0) starts below every rowid: a migration can make a row at 0 (acts's "nobody
 * githost can name"), which the manifest counts. A page never ends at or before 0, which as `after`
 * would mean the first page again.
 */
function selectPage(sql: SqlStorage, t: Table, top: Top, after: number): Page {
  const from = after === 0 ? Number.MIN_SAFE_INTEGER : after;
  const cols = t.columns.map(q).join(", ");
  const page =
    top === "copied"
      ? sql.exec<Record<string, SqlStorageValue>>(
          `SELECT rowid AS _rowid_, * FROM ${q(copied(t.name))} WHERE rowid > ?1 ORDER BY rowid LIMIT ${String(PAGE_ROWS)}`,
          from,
        )
      : sql.exec<Record<string, SqlStorageValue>>(
          // The moment's columns by name: a column a migration added since isn't the snapshot's.
          `SELECT * FROM (
             SELECT rowid AS _rowid_, ${cols} FROM ${q(t.name)} WHERE rowid > ?1 AND rowid <= ?2 AND rowid NOT IN (SELECT _rowid_ FROM ${q(saved(t.name))} WHERE _rowid_ > ?1)
             UNION ALL SELECT _rowid_, ${cols} FROM ${q(saved(t.name))} WHERE _rowid_ > ?1
           ) ORDER BY _rowid_ LIMIT ${String(PAGE_ROWS)}`,
          from,
          top,
        );
  const emptied = EMPTIED[t.name] ?? {};
  const rows: unknown[][] = [];
  let bytes = 0;
  let last = from;
  let more = false;
  let seen = 0;
  for (const r of page) {
    seen++;
    const row = t.columns.map((c) => (c in emptied ? null : encode(r[c])));
    const n = JSON.stringify(row).length;
    if (rows.length > 0 && last > 0 && bytes + n > PAGE_BYTES) {
      more = true;
      break;
    }
    rows.push(row);
    bytes += n;
    const at = r._rowid_;
    if (typeof at === "number") last = at;
  }
  // A full batch may have more after it: the next page says.
  if (!more && seen === PAGE_ROWS) more = true;
  return { columns: t.columns, rows, next: more ? last : null };
}

/** Up to `limit` of the account ids the snapshot's rows name, after `after`, in order. */
function selectPeople(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM export_people WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** The packs the open snapshot pins: collection leaves them be until it ends. */
const PINNED = "NOT EXISTS (SELECT 1 FROM export_pins x WHERE x.key = g.key)";

export type { Classes, OpenExport, Top };
export {
  exportMigrations as migrations,
  PINNED,
  drop,
  dropBeforeMigrating,
  hasSnapshot,
  keepAfterMigrating,
  holdExport as hold,
  insertExport as insert,
  sameMigrations,
  selectExport as select,
  selectPage,
  selectPeople,
  snapshot,
  copied,
  unclassified,
  userTables,
};
