// Export and restore of one repository (docs/selfhost/backup.md): the Repo DO's side.
//
// Export: `exportStart` fixes one consistent moment without copying the repository. In one
// transaction it records each exported table's highest rowid and installs triggers, so that from
// then on the first change to a row that existed (update, delete, or a REPLACE that removes it)
// first saves the row as it was into a shadow table (`_x_o_<table>`). `exportRows` pages the live
// table up to that rowid and prefers a row's saved copy: every page belongs to the moment, and the
// extra storage is only the rows changed while the export is open. The client fetches the git
// packs (pinned against deletion meanwhile) and other R2 objects one per request
// (repo/export-routes.ts). `exportDrop` (or the alarm, a day later) removes triggers and shadows.
//
// Restore, into an empty repository: `restoreStart` checks the export can be restored here (this
// githost knows every migration it records), `restoreRows` stages pages of rows, the client uploads
// the packs and objects to this repository's own R2 keys, and `restoreCommit` replaces the tables in
// one transaction: it brings an empty schema to the export's migrations, inserts the rows, applies
// the migrations the export predates (the same path an upgrade takes), then puts back this
// repository's identity and access.
//
// Everything that crosses a boundary is a bounded page; the rest is local SQLite work.
import type {
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { ftsRebuild } from "../search/repo";
import {
  appliedMigrations,
  applyAspectMigrations,
  type Migration,
} from "../migrate";
import { r2Layout } from "../layout";
import { isJsonObject, type Json, type JsonObject, parseJson } from "../json";

/** The export format (docs/selfhost/backup.md). Bumped only for a change old readers can't follow. */
export const EXPORT_FORMAT = 1;
/** Most bytes of rows one page carries, either way. */
export const PAGE_BYTES = 4 << 20;
/** How long an unfinished snapshot or restore is kept before the alarm drops it. */
export const KEEP_MS = 24 * 3600_000;

/**
 * Tables an export leaves out, and why. Everything else in the Repo DO is exported, so a table
 * added later is exported unless it is listed here.
 */
export const NOT_EXPORTED: Record<string, string> = {
  _migrations: "recorded in the manifest",
  // When each retention pass is next due (src/retention.ts): losing it costs one early pass.
  _retention: "retention scheduling: the next alarm pass records it again",
  // What each item's last involvement snapshot carried (search/involve.ts): without it, a restore sends each item at its next event.
  _involve_sent:
    "involvement snapshots sent: a restore sends each item again at its next event",
  rate: "rate-limit windows: momentary",
  rate_writes: "rate-limit windows: momentary",
  pack_garbage: "packs awaiting deletion",
  pack_live: "the reclaim scan's findings: the next scan records them again",
  // The tree mirror (src/treemirror.ts): a view of the default branch, rebuilt by the alarm.
  tree_rows: "the tree mirror: rebuilt from git by the alarm",
  tree_bytes: "the tree mirror: rebuilt from git by the alarm",
  tree_state: "the tree mirror: rebuilt from git by the alarm",
  sweeps: "deletions in progress",
  pack_releases: "deletions in progress",
  pack_holders:
    "a fork network's pack ledger: a restore is a repository of its own",
  forks: "a fork network's members: a restore is a repository of its own",
  ci_secrets:
    "stored under this instance's CI_SECRETS_KEYS and bound to this repository (ci/at-rest.ts): set secrets again after a restore",
  ci_caches: "CI caches: rebuilt by the next run",
  ci_dispatches: "CI work in flight: a restore must not start runs",
  ci_registrations: "CI work in flight",
  ci_concurrency: "CI work in flight",
  // Search (src/search/repo.ts): derived, and rebuilt. The issue and comment indexes are rebuilt
  // from their tables by the restore; commits and code are rebuilt from git by the search queue.
  issues_fts: "search index: rebuilt from the issues table on restore",
  comments_fts: "search index: rebuilt from the comments table on restore",
  commits_fts: "search index: rebuilt from git by the commit walk",
  commit_index: "search index: rebuilt from git by the commit walk",
  commit_walk: "search index: the commit walk starts again",
  code_index:
    "code search manifest: its segments are rebuilt from git (BACKUP.md)",
  code_garbage: "code search segments awaiting deletion",
  // Overlap and watches (src/overlap/store.ts): derived from pushes.
  branch_paths: "derived: rebuilt from the next push of each branch",
  branch_paths_pending: "derived: rebuilt from the next push of each branch",
  overlap_seen:
    "derived: overlap notices already sent; at worst one is sent again",
  watch_pages: "watch notices in flight: a restore must not send them again",
  // Watches (src/watches/store.ts): the watches are exported; pushes in flight are not.
  watch_pending: "watch notices in flight: a restore must not send them again",
  // The record summary (src/repo/record.ts): derived from git, computed again after the restore.
  record_summary: "derived: computed again from git after the restore",
  record_projects: "derived: computed again from git after the restore",
  record_activity: "derived: computed again from git after the restore",
  record_issues: "derived: rebuilt from git by the next record pass",
  record_issues_next:
    "derived: a rebuild in progress, started over after the restore",
  record_schema_keys:
    "derived: recomputed by the next rebuild of the issue index",
  record_schema_values:
    "derived: recomputed by the next rebuild of the issue index",
  // Decisions asked of you (src/repo/record-feed.ts): what the Inboxes were told, and changes in flight.
  decision_for:
    "derived: the next record pass tells every login its open decisions again",
  record_feed:
    "feed entries in flight: the next record pass sends decisions again",
};
/** Meta keys that belong to the repository a restore lands in, not to the export. */
const IDENTITY_META = [
  "key",
  "name",
  "full_name",
  "repo_id",
  "tenant_id",
  "network",
  "parent",
  "parent_id",
  "fork",
  "org",
  "org_id",
  "org_login",
  "secrets_key_id",
  "secrets_pk",
  "secrets_sk",
  "state_v",
  "state_dirty",
];
/** Tables that say who may use the repository: a restore keeps the target's. */
const ACCESS_TABLES = ["access_meta", "collaborators", "team_grants"];

export type ExportTable = { name: string; columns: string[]; rows: number };
export type ExportManifest = {
  format: number;
  id: string;
  /** The repository as exported: owner/name, its storage key, visibility. */
  repo: {
    full_name: string;
    key: string;
    visibility: string | null;
    default_branch: string | null;
  };
  exported_at: string;
  /** Every migration the exported state had applied, "aspect/version". */
  migrations: string[];
  r2_layout: number;
  tables: ExportTable[];
  /** Git packs: the R2 key under packs/ with the storage key as `{key}`; `r2` is where it lies now (a fork's, under its network's key). */
  packs: { key: string; r2: string; bytes: number; objects: number }[];
  /** The storage key's R2 prefixes the client lists for other objects (assets, CI logs). */
  prefixes: string[];
  not_exported: Record<string, string>;
};

/**
 * What a restore reads of an export's manifest. The client sends the manifest, so restoreStart
 * checks this much of it (restorable) and keeps only this.
 */
export type RestoreManifest = {
  format: number;
  migrations: string[];
  r2_layout: number;
  tables: { name: string }[];
  repo: { full_name: string };
  packs: { key: string }[];
  prefixes: string[];
};

const stringsOf = (v: Json | undefined): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;

/** Each object's string `k` (each table's name, each pack's key); undefined if one has none. */
function fieldsOf(v: Json | undefined, k: string): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const x of v) {
    const f = isJsonObject(x) ? x[k] : undefined;
    if (typeof f !== "string") return undefined;
    out.push(f);
  }
  return out;
}

/** `v` as a manifest this version restores from: its format first, then its shape. */
function restorable(v: JsonObject): RestoreManifest {
  if (v.format !== EXPORT_FORMAT)
    throw new RestoreError(
      `not a githost export this version reads (format ${typeof v.format === "number" ? v.format : "?"}; this reads ${EXPORT_FORMAT})`,
    );
  const migrations = stringsOf(v.migrations);
  const prefixes = stringsOf(v.prefixes);
  const tables = fieldsOf(v.tables, "name");
  const packs = fieldsOf(v.packs, "key");
  const fullName = isJsonObject(v.repo) ? v.repo.full_name : undefined;
  if (
    migrations === undefined ||
    prefixes === undefined ||
    tables === undefined ||
    packs === undefined ||
    typeof v.r2_layout !== "number" ||
    typeof fullName !== "string"
  )
    throw new RestoreError(
      "not a githost export's manifest: migrations, r2_layout, tables, repo, packs and prefixes are as an export writes them",
    );
  return {
    format: EXPORT_FORMAT,
    migrations,
    r2_layout: v.r2_layout,
    tables: tables.map((name) => ({ name })),
    repo: { full_name: fullName },
    packs: packs.map((key) => ({ key })),
    prefixes,
  };
}

/** A staged row's columns and values, as restoreRows stored them. */
const stagedRow = (r: { cols: string; row: string }) => ({
  cols: JSON.parse(r.cols) as string[],
  vals: JSON.parse(r.row) as unknown[],
});

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
type Row = Record<string, SqlStorageValue>;

/**
 * The Repo DO's own tables (not SQLite's, Cloudflare's, or the snapshot and staging ones). An FTS5
 * table is one of them; its shadow tables (`<name>_data`, `_idx`, …) are not: they belong to it,
 * go when it's dropped, and can't be dropped or copied on their own.
 */
function userTables(sql: SqlStorage): string[] {
  const all = sql
    .exec<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray();
  const virtual = all
    .filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? ""))
    .map((t) => t.name);
  const shadow = (n: string) =>
    virtual.some(
      (v) =>
        n.startsWith(`${v}_`) &&
        /^(data|idx|docsize|config|content)$/.test(n.slice(v.length + 1)),
    );
  return all.map((r) => r.name).filter((n) => !shadow(n));
}
const columnsOf = (sql: SqlStorage, t: string) =>
  sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t)
    .toArray()
    .map((c) => c.name);
/** A meta key's value; undefined when it's unset (or there's no meta table). */
const meta = (sql: SqlStorage, k: string): string | undefined => {
  try {
    return sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
      .toArray()[0]?.v;
  } catch {
    return undefined;
  }
};

const STATE =
  "CREATE TABLE IF NOT EXISTS _x_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)";

/** The shadow table that keeps `t`'s rows as they were at the moment, once changed. */
const shadow = (t: string) => `_x_o_${t}`;

/** Drop the snapshot, if any: its triggers on the live tables, its shadows, pins and state. */
export function exportDrop(sql: SqlStorage): void {
  sql.exec(STATE);
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_x\\_%' ESCAPE '\\'",
    )
    .toArray())
    sql.exec(`DROP TRIGGER ${q(t.name)}`);
  for (const t of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_x\\_%' ESCAPE '\\' AND name != '_x_state'",
    )
    .toArray())
    sql.exec(`DROP TABLE ${q(t.name)}`);
  sql.exec("DELETE FROM _x_state");
}

/**
 * SQL matching the rows of `t` that a new row (NEW) would collide with on its primary key or a
 * unique index: the rows a REPLACE deletes without firing delete triggers. "0" when none.
 */
function collisions(sql: SqlStorage, t: string): string {
  // An index column's name is null where it indexes an expression: NEW can't be matched on it.
  const keys: (string | null)[][] = [];
  const pk = sql
    .exec<{ name: string; pk: number }>(
      "SELECT name, pk FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk",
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
 * trigger's, so under an upsert (INSERT … ON CONFLICT DO UPDATE fires the insert trigger, then the
 * update trigger, on the same row) an OR IGNORE save failed the change on the shadow's unique
 * _rowid_. A one-row meta table's every upsert failed while an export was open.
 */
function installTriggers(sql: SqlStorage, t: string, top: number): void {
  const save = (where: string) =>
    `INSERT INTO ${q(shadow(t))} SELECT rowid, * FROM ${q(t)} WHERE rowid <= ${top} AND (${where}) AND rowid NOT IN (SELECT _rowid_ FROM ${q(shadow(t))});`;
  const hit = collisions(sql, t);
  sql.exec(
    `CREATE TRIGGER ${q(`_x_u_${t}`)} BEFORE UPDATE ON ${q(t)} BEGIN ${save(`rowid = OLD.rowid OR ${hit}`)} END`,
  );
  sql.exec(
    `CREATE TRIGGER ${q(`_x_d_${t}`)} BEFORE DELETE ON ${q(t)} WHEN OLD.rowid <= ${top} BEGIN ${save("rowid = OLD.rowid")} END`,
  );
  if (hit !== "0")
    sql.exec(
      `CREATE TRIGGER ${q(`_x_i_${t}`)} BEFORE INSERT ON ${q(t)} BEGIN ${save(hit)} END`,
    );
}

/**
 * Install the open snapshot's triggers again, as this code writes them: a snapshot started by an
 * older githost keeps its triggers across the upgrade, and theirs failed an upsert (installTriggers).
 * At the Repo DO's start; nothing to do without a snapshot. One transaction, the caller's.
 */
export function refreshSnapshotTriggers(sql: SqlStorage): void {
  if (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_x_state'",
      )
      .toArray().length === 0
  )
    return;
  const raw = sql
    .exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'tops'")
    .toArray()[0]?.v;
  if (raw === undefined) return;
  const parsed = parseJson(raw);
  if (!isJsonObject(parsed)) return;
  const tables = new Set(
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .toArray()
      .map((r) => r.name),
  );
  for (const [t, top] of Object.entries(parsed)) {
    if (typeof top !== "number" || !tables.has(t) || !tables.has(shadow(t)))
      continue;
    for (const kind of ["u", "d", "i"])
      sql.exec(`DROP TRIGGER IF EXISTS ${q(`_x_${kind}_${t}`)}`);
    installTriggers(sql, t, top);
  }
}

/** Snapshot every exported table (one transaction) and describe it. Replaces any earlier snapshot. */
export function exportStart(
  storage: DurableObjectStorage,
  repo: {
    full_name: string;
    key: string;
    visibility: string | null;
    default_branch: string | null;
  },
): ExportManifest {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    exportDrop(sql);
    sql.exec(STATE);
    const tables: ExportTable[] = [];
    const tops: Record<string, number> = {};
    for (const t of userTables(sql)) {
      if (t in NOT_EXPORTED) continue;
      // A table without rowids has nothing to bound the moment by (test/export.test.ts refuses one).
      if (
        /without\s+rowid/i.test(
          sql
            .exec<{ sql: string }>(
              "SELECT sql FROM sqlite_master WHERE name = ?",
              t,
            )
            .one().sql,
        )
      )
        throw new Error(`export: table ${t} is WITHOUT ROWID`);
      // The moment: rows up to the highest rowid now. Later inserts get higher rowids (SQLite
      // gives max + 1, and AUTOINCREMENT never reuses), so paging up to it leaves them out.
      const top = sql
        .exec<{ top: number | null; n: number }>(
          `SELECT max(rowid) AS top, COUNT(*) AS n FROM ${q(t)}`,
        )
        .one();
      tops[t] = top.top ?? 0;
      sql.exec(
        `CREATE TABLE ${q(shadow(t))} AS SELECT rowid AS _rowid_, * FROM ${q(t)} WHERE 0`,
      );
      sql.exec(
        `CREATE UNIQUE INDEX ${q(`_x_ix_${t}`)} ON ${q(shadow(t))} (_rowid_)`,
      );
      installTriggers(sql, t, tops[t]);
      tables.push({ name: t, columns: columnsOf(sql, t), rows: top.n });
    }
    sql.exec("INSERT INTO _x_state VALUES ('tops', ?)", JSON.stringify(tops));
    // AUTOINCREMENT counters: a restored repository must not reuse an id the export had used.
    sql.exec(
      "CREATE TABLE _x_sqlite_sequence AS SELECT rowid AS _rowid_, name, seq FROM sqlite_sequence",
    );
    tables.push({
      name: "sqlite_sequence",
      columns: ["name", "seq"],
      rows: sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _x_sqlite_sequence")
        .one().n,
    });
    const packs = sql
      .exec<{ key: string; bytes: number; objects: number }>(
        "SELECT key, bytes, objects FROM packs ORDER BY seq",
      )
      .toArray()
      .map((p) => ({
        ...p,
        r2: p.key,
        key: p.key.replace(/^[^/]+\//, "{key}/"),
      }));
    // The packs the moment's refs need: kept from deletion until the export ends (pinnedUntil).
    sql.exec("CREATE TABLE _x_pins (key TEXT PRIMARY KEY)");
    for (const p of packs)
      sql.exec("INSERT OR IGNORE INTO _x_pins (key) VALUES (?)", p.r2);
    const m: ExportManifest = {
      format: EXPORT_FORMAT,
      id: crypto.randomUUID(),
      repo,
      exported_at: new Date().toISOString(),
      migrations: [...appliedMigrations(sql)].sort(),
      r2_layout: r2Layout(sql),
      tables,
      packs,
      prefixes: ["assets/{key}/", "ci/{key}/"],
      not_exported: NOT_EXPORTED,
    };
    sql.exec(
      "INSERT OR REPLACE INTO _x_state VALUES ('manifest', ?), ('until', ?)",
      JSON.stringify(m),
      String(Date.now() + KEEP_MS),
    );
    return m;
  });
}

/** The current snapshot's manifest, if `id` names it; undefined if not (or there's none). */
export function exportManifest(
  sql: SqlStorage,
  id: string,
): ExportManifest | undefined {
  sql.exec(STATE);
  const v = sql
    .exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'manifest'")
    .toArray()[0]?.v;
  if (v === undefined) return undefined;
  const m = JSON.parse(v) as ExportManifest;
  return m.id === id ? m : undefined;
}

/** A value as JSON: blobs as {"$base64"}; a column the row lacks as undefined (null in the JSON array). */
function enc(v: SqlStorageValue | undefined): unknown {
  if (v instanceof ArrayBuffer) {
    const b = new Uint8Array(v);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000)
      s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { $base64: btoa(s) };
  }
  return v;
}
function dec(v: unknown): SqlStorageValue {
  if (typeof v === "object" && v !== null && "$base64" in v)
    return Uint8Array.from(atob(String(v.$base64)), (c) => c.charCodeAt(0))
      .buffer;
  return v as SqlStorageValue;
}

/** What an export changes in a row on the way out: webhook secrets stay on the instance. */
function scrub(table: string, cols: string[], row: unknown[]): unknown[] {
  if (table !== "hooks") return row;
  const i = cols.indexOf("config");
  const config = row[i];
  if (i < 0 || typeof config !== "string") return row;
  try {
    const c: unknown = JSON.parse(config);
    if (typeof c === "object" && c !== null && "secret" in c) {
      Reflect.deleteProperty(c, "secret");
      row[i] = JSON.stringify(c);
    }
  } catch {
    // not JSON: leave it
  }
  return row;
}

export class ExportGone extends Error {}

/**
 * The moment's rows of `table` after `after` (a rowid): the live rows up to the moment's highest
 * rowid, each replaced by its saved copy if it has changed since. At most PAGE_BYTES of them.
 */
export function exportRows(
  sql: SqlStorage,
  id: string,
  table: string,
  after: number,
): { columns: string[]; rows: unknown[][]; next: number | null } | undefined {
  const m = exportManifest(sql, id);
  if (m === undefined) return undefined;
  const t = m.tables.find((x) => x.name === table);
  if (t === undefined) return undefined;
  // An upgrade in the middle may have changed tables under the triggers: the moment is lost.
  if ([...appliedMigrations(sql)].sort().join() !== m.migrations.join())
    throw new ExportGone(
      "githost was upgraded during this export; start it again",
    );
  const page =
    table === "sqlite_sequence"
      ? `SELECT * FROM _x_sqlite_sequence WHERE _rowid_ > ?1 ORDER BY _rowid_ LIMIT 5000`
      : `SELECT * FROM (
           SELECT rowid AS _rowid_, * FROM ${q(table)} WHERE rowid > ?1 AND rowid <= ?2 AND rowid NOT IN (SELECT _rowid_ FROM ${q(shadow(table))} WHERE _rowid_ > ?1)
           UNION ALL SELECT * FROM ${q(shadow(table))} WHERE _rowid_ > ?1
         ) ORDER BY _rowid_ LIMIT 5000`;
  const top =
    (
      JSON.parse(
        sql.exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'tops'").one()
          .v,
      ) as Record<string, number>
    )[table] ?? 0;
  const rows: unknown[][] = [];
  let bytes = 0;
  let last = after;
  let more = false;
  let seen = 0;
  for (const r of table === "sqlite_sequence"
    ? sql.exec<Row>(page, after)
    : sql.exec<Row>(page, after, top)) {
    seen++;
    const row = scrub(
      table,
      t.columns,
      t.columns.map((c) => enc(r[c])),
    );
    const n = JSON.stringify(row).length;
    if (rows.length > 0 && bytes + n > PAGE_BYTES) {
      more = true;
      break;
    }
    rows.push(row);
    bytes += n;
    last = r._rowid_ as number;
  }
  // A full batch of 5,000 may have more after it: the next page says.
  if (!more && seen === 5000) more = true;
  return { columns: t.columns, rows, next: more ? last : null };
}

// ---- restore ----

const RSTATE =
  "CREATE TABLE IF NOT EXISTS _r_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)";
const RROWS =
  "CREATE TABLE IF NOT EXISTS _r_rows (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)";

export class RestoreError extends Error {}

/** Begin a restore of `manifest` (the client's) into this (empty) repository. Returns the restore's id. */
export function restoreStart(
  storage: DurableObjectStorage,
  manifest: JsonObject,
  list: readonly Migration[],
): string {
  const sql = storage.sql;
  const m = restorable(manifest);
  const known = new Set(list.map((x) => `${x.aspect}/${x.version}`));
  const unknown = m.migrations.filter((k) => !known.has(k));
  if (unknown.length > 0)
    throw new RestoreError(
      `the export comes from a newer githost (migrations ${unknown.slice(0, 5).join(", ")}): upgrade this instance first`,
    );
  for (const t of ["refs", "packs", "issues", "releases"])
    if (sql.exec(`SELECT 1 FROM ${q(t)} LIMIT 1`).toArray().length > 0)
      throw new RestoreError(
        "restore needs an empty repository: this one already has " + t,
      );
  const id = crypto.randomUUID();
  storage.transactionSync(() => {
    restoreDrop(sql);
    sql.exec(RSTATE);
    sql.exec(RROWS);
    sql.exec(
      "INSERT INTO _r_state VALUES ('id', ?), ('manifest', ?), ('until', ?)",
      id,
      JSON.stringify(m),
      String(Date.now() + KEEP_MS),
    );
  });
  return id;
}

function restoreState(sql: SqlStorage, id: string): RestoreManifest {
  sql.exec(RSTATE);
  const got = Object.fromEntries(
    sql
      .exec<{ k: string; v: string }>("SELECT k, v FROM _r_state")
      .toArray()
      .map((r) => [r.k, r.v]),
  );
  if (got.id !== id || got.manifest === undefined)
    throw new RestoreError(
      "no such restore (it may have expired: start again)",
    );
  // restoreStart stored it, checked.
  return JSON.parse(got.manifest) as RestoreManifest;
}

/** The manifest of restore `id` (for the routes: its packs and prefixes). */
export function restoreManifest(sql: SqlStorage, id: string): RestoreManifest {
  return restoreState(sql, id);
}

/** Stage a page of rows. */
export function restoreRows(
  sql: SqlStorage,
  id: string,
  table: string,
  columns: string[],
  rows: unknown[][],
): number {
  const m = restoreState(sql, id);
  if (!m.tables.some((t) => t.name === table))
    throw new RestoreError(`the export has no table ${table}`);
  const cols = JSON.stringify(columns);
  for (const r of rows)
    sql.exec(
      "INSERT INTO _r_rows (tbl, cols, row) VALUES (?, ?, ?)",
      table,
      cols,
      JSON.stringify(r),
    );
  return rows.length;
}

/** Drop a restore's staging. */
export function restoreDrop(sql: SqlStorage): void {
  sql.exec("DROP TABLE IF EXISTS _r_rows");
  sql.exec("DROP TABLE IF EXISTS _r_state");
}

/**
 * Replace this repository's tables with the staged export, in one transaction. `key` is this
 * repository's storage key (its packs' new prefix). Returns the number of rows restored.
 */
export function restoreCommit(
  storage: DurableObjectStorage,
  id: string,
  list: readonly Migration[],
  key: string,
): number {
  const sql = storage.sql;
  const m = restoreState(sql, id);
  return storage.transactionSync(() => {
    // This repository's identity and access, kept.
    const keepMeta = sql
      .exec<{ k: string; v: string }>(
        `SELECT k, v FROM meta WHERE k IN (${IDENTITY_META.map(() => "?").join(", ")})`,
        ...IDENTITY_META,
      )
      .toArray();
    const lastEvent =
      sql
        .exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events")
        .one().s ?? 0;
    const keep = ACCESS_TABLES.map((t) => ({
      table: t,
      cols: columnsOf(sql, t),
      rows: sql.exec<Row>(`SELECT * FROM ${q(t)}`).toArray(),
    }));
    // An empty schema at the export's migrations.
    for (const t of userTables(sql)) sql.exec(`DROP TABLE ${q(t)}`);
    sql.exec("DROP TABLE IF EXISTS _migrations");
    sql.exec("DELETE FROM sqlite_sequence");
    const had = new Set(m.migrations);
    applyAspectMigrations(
      storage,
      list.filter((x) => had.has(`${x.aspect}/${x.version}`)),
    );
    // The rows, by column name (a column the schema lacks is dropped; one the export lacks takes its default).
    let n = 0;
    const colsOf = new Map<string, Set<string>>();
    for (const r of sql
      .exec<{ tbl: string; cols: string; row: string }>(
        "SELECT tbl, cols, row FROM _r_rows ORDER BY seq",
      )
      .toArray()) {
      const { cols, vals } = stagedRow(r);
      if (r.tbl === "sqlite_sequence") {
        sql.exec(
          "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
          vals[cols.indexOf("name")],
          vals[cols.indexOf("seq")],
        );
        continue;
      }
      if (ACCESS_TABLES.includes(r.tbl)) continue;
      if (!colsOf.has(r.tbl)) {
        const have = columnsOf(sql, r.tbl);
        // Migrations only add (expand, then contract), so a table the export had is here unless a
        // later release dropped it on purpose; anything else is a bug, and losing rows quietly is worse.
        if (have.length === 0)
          throw new RestoreError(
            `table ${r.tbl} doesn't exist after the export's migrations: not restoring`,
          );
        colsOf.set(r.tbl, new Set(have));
      }
      const have = colsOf.get(r.tbl)!;
      const use = cols
        .map((c, i) => [c, i] as const)
        .filter(([c]) => have.has(c));
      if (use.length === 0) continue;
      // OR REPLACE: a row an applied migration seeded (meta defaults) gives way to the exported one.
      sql.exec(
        `INSERT OR REPLACE INTO ${q(r.tbl)} (${use.map(([c]) => q(c)).join(", ")}) VALUES (${use.map(() => "?").join(", ")})`,
        ...use.map(([, i]) => dec(vals[i])),
      );
      n++;
    }
    // The migrations the export predates: the upgrade path.
    applyAspectMigrations(storage, list);
    // Identity and access back.
    sql.exec(
      `DELETE FROM meta WHERE k IN (${IDENTITY_META.map(() => "?").join(", ")})`,
      ...IDENTITY_META,
    );
    for (const r of keepMeta)
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", r.k, r.v);
    // The objects were uploaded at the export's layout's paths: that is this repository's layout now.
    sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('r2_layout', ?)",
      String(m.r2_layout),
    );
    // Event seqs keep climbing past any this repository already sent (the index drops a seq it has seen).
    sql.exec(
      "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'repo_events'",
      lastEvent,
    );
    sql.exec(
      "INSERT INTO sqlite_sequence (name, seq) SELECT 'repo_events', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repo_events')",
      lastEvent,
    );
    for (const { table: t, cols: kept, rows } of keep) {
      sql.exec(`DELETE FROM ${q(t)}`);
      const have = new Set(columnsOf(sql, t));
      for (const row of rows) {
        const cols = kept.filter((c) => have.has(c));
        sql.exec(
          `INSERT INTO ${q(t)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ...cols.map((c) => row[c]),
        );
      }
    }
    // The exported visibility and protected patterns are the repository's settings.
    const access = m.tables.find((t) => t.name === "access_meta");
    if (access !== undefined) {
      const r = sql
        .exec<{ row: string; cols: string }>(
          "SELECT row, cols FROM _r_rows WHERE tbl = 'access_meta' LIMIT 1",
        )
        .toArray()[0];
      if (r !== undefined) {
        const { cols, vals } = stagedRow(r);
        for (const c of ["visibility", "protected", "created_at"])
          if (cols.includes(c))
            sql.exec(
              `UPDATE access_meta SET ${q(c)} = ?`,
              vals[cols.indexOf(c)],
            );
      }
    }
    // Packs under this repository's key; nothing fans out again, webhooks wait to be switched on,
    // and the index hears every pull request afresh.
    sql.exec("UPDATE packs SET key = ? || substr(key, instr(key, '/'))", key);
    // History keeps the names it recorded, but a reference within the repository follows it to its new name.
    // An export's full_name is "" where its repository had none recorded (exportedRepo).
    const full = meta(sql, "full_name");
    if (
      full !== undefined &&
      m.repo.full_name !== "" &&
      full !== m.repo.full_name
    )
      sql.exec(
        "UPDATE issue_events SET data = json_set(data, '$.source.repo', ?) WHERE event = 'cross-referenced' AND json_extract(data, '$.source.repo') = ?",
        full,
        m.repo.full_name,
      );
    sql.exec("UPDATE repo_events SET sent = 1");
    sql.exec("UPDATE hooks SET active = 0");
    sql.exec("UPDATE reviews SET dirty = 1");
    // The issue and comment indexes, from the rows just restored (their triggers saw only part).
    ftsRebuild(sql);
    restoreDrop(sql);
    return n;
  });
}

/**
 * Until when the live snapshot pins its packs, or null when there is none. While it lives, the
 * packs it lists are kept even after a repack retires them, so an export that has
 * started can always finish, however slow its client: until it's dropped or its day is up.
 * The pins are `_x_pins`, the packs the manifest lists.
 */
export function pinnedUntil(sql: SqlStorage, now: number): number | null {
  if (
    sql
      .exec("SELECT 1 FROM sqlite_master WHERE name IN ('_x_state', '_x_pins')")
      .toArray().length < 2
  )
    return null;
  const until = Number(
    sql
      .exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'until'")
      .toArray()[0]?.v ?? 0,
  );
  return until > now ? until : null;
}

/** The SQL condition that leaves out pinned packs (`key` is the R2 key), for pinnedUntil's answer. */
export const unpinned = (until: number | null): string =>
  until === null ? "1" : "key NOT IN (SELECT key FROM _x_pins)";

/** Drop a snapshot or a restore whose time is up (the Repo DO's alarm). */
export function expireExportState(sql: SqlStorage, now: number): void {
  for (const [t, drop] of [
    ["_x_state", () => exportDrop(sql)],
    ["_r_state", () => restoreDrop(sql)],
  ] as const) {
    if (
      sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", t).toArray()
        .length === 0
    )
      continue;
    const until = Number(
      sql
        .exec<{ v: string }>(`SELECT v FROM ${t} WHERE k = 'until'`)
        .toArray()[0]?.v ?? 0,
    );
    // 0: no `until` recorded.
    if (until > 0 && until < now) drop();
  }
}

/** The repository as an export describes it. */
export function exportedRepo(
  sql: SqlStorage,
  key: string,
  defaultBranch: string | null,
): ExportManifest["repo"] {
  const visibility = (() => {
    try {
      return (
        sql
          .exec<{ visibility: string }>(
            "SELECT visibility FROM access_meta LIMIT 1",
          )
          .toArray()[0]?.visibility ?? null
      );
    } catch {
      return null;
    }
  })();
  return {
    full_name: meta(sql, "full_name") ?? "",
    key,
    visibility,
    default_branch: defaultBranch,
  };
}
