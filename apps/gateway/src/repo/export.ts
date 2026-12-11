// Export and restore of one repository (docs/BACKUP.md): the Repo DO's side.
//
// Export: `exportStart` copies every exported table into a snapshot (`_x_<table>`) in one
// transaction, so the export is one consistent moment however long the download takes. The client
// then reads it a page at a time (`exportRows`, at most PAGE_BYTES each) and fetches the git packs
// and other R2 objects one per request (repo/export-routes.ts). `exportDrop` (or the alarm, a day
// later) removes the snapshot.
//
// Restore, into an empty repository: `restoreStart` checks the export can be restored here (this
// githost knows every migration it records), `restoreRows` stages pages of rows, the client uploads
// the packs and objects to this repository's own R2 keys, and `restoreCommit` replaces the tables in
// one transaction: it brings an empty schema to the export's migrations, inserts the rows, applies
// the migrations the export predates (the same path an upgrade takes), then puts back this
// repository's identity and access.
//
// The copies are local SQLite work (no subrequests); everything that crosses a boundary is a
// bounded page.
import { ftsRebuild } from "../search/repo";
import { appliedMigrations, applyAspectMigrations, type Migration } from "../migrate";
import { r2Layout } from "../layout";

/** The export format (docs/BACKUP.md). Bumped only for a change old readers can't follow. */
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
  rate: "rate-limit windows: momentary",
  rate_writes: "rate-limit windows: momentary",
  pack_garbage: "packs awaiting deletion",
  sweeps: "deletions in progress",
  pack_releases: "deletions in progress",
  pack_holders: "a fork network's pack ledger: a restore is a repository of its own",
  forks: "a fork network's members: a restore is a repository of its own",
  ci_secrets: "encrypted to this instance's key; re-enter secrets after a restore",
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
  code_index: "code search manifest: its segments are rebuilt from git (BACKUP.md)",
  code_garbage: "code search segments awaiting deletion",
};
/** Meta keys that belong to the repository a restore lands in, not to the export. */
const IDENTITY_META = ["key", "name", "full_name", "repo_id", "network", "parent", "parent_id", "fork", "org", "org_id", "org_login", "secrets_key_id", "secrets_pk", "secrets_sk", "state_v", "state_dirty"];
/** Tables that say who may use the repository: a restore keeps the target's. */
const ACCESS_TABLES = ["access_meta", "collaborators", "team_grants"];

export type ExportTable = { name: string; columns: string[]; rows: number };
export type ExportManifest = {
  format: number;
  id: string;
  /** The repository as exported: owner/name, its storage key, visibility. */
  repo: { full_name: string; key: string; visibility: string | null; default_branch: string | null };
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

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const snap = (t: string) => `_x_${t}`;
type Row = Record<string, SqlStorageValue>;

/**
 * The Repo DO's own tables (not SQLite's, Cloudflare's, or the snapshot and staging ones). An FTS5
 * table is one of them; its shadow tables (`<name>_data`, `_idx`, …) are not: they belong to it,
 * go when it's dropped, and can't be dropped or copied on their own.
 */
function userTables(sql: SqlStorage): string[] {
  const all = sql
    .exec<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name")
    .toArray();
  const virtual = all.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? "")).map((t) => t.name);
  const shadow = (n: string) => virtual.some((v) => n.startsWith(`${v}_`) && /^(data|idx|docsize|config|content)$/.test(n.slice(v.length + 1)));
  return all.map((r) => r.name).filter((n) => !shadow(n));
}
const columnsOf = (sql: SqlStorage, t: string) => sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t).toArray().map((c) => c.name);
const meta = (sql: SqlStorage, k: string) => {
  try {
    return sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  } catch {
    return null;
  }
};

const STATE = "CREATE TABLE IF NOT EXISTS _x_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)";

/** Drop the snapshot, if any. */
export function exportDrop(sql: SqlStorage): void {
  sql.exec(STATE);
  for (const t of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_x\\_%' ESCAPE '\\'").toArray()) sql.exec(`DROP TABLE ${q(t.name)}`);
}

/** Snapshot every exported table (one transaction) and describe it. Replaces any earlier snapshot. */
export function exportStart(storage: DurableObjectStorage, repo: { full_name: string; key: string; visibility: string | null; default_branch: string | null }): ExportManifest {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    exportDrop(sql);
    sql.exec(STATE);
    const tables: ExportTable[] = [];
    for (const t of userTables(sql)) {
      if (t in NOT_EXPORTED) continue;
      sql.exec(`CREATE TABLE ${q(snap(t))} AS SELECT rowid AS _rowid_, * FROM ${q(t)}`);
      const rows = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(snap(t))}`).one().n;
      tables.push({ name: t, columns: columnsOf(sql, t), rows });
    }
    // AUTOINCREMENT counters: a restored repository must not reuse an id the export had used.
    sql.exec("CREATE TABLE _x_sqlite_sequence AS SELECT rowid AS _rowid_, name, seq FROM sqlite_sequence");
    tables.push({ name: "sqlite_sequence", columns: ["name", "seq"], rows: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _x_sqlite_sequence").one().n });
    const packs = sql
      .exec<{ key: string; bytes: number; objects: number }>("SELECT key, bytes, objects FROM packs ORDER BY seq")
      .toArray()
      .map((p) => ({ ...p, r2: p.key, key: p.key.replace(/^[^/]+\//, "{key}/") }));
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
    sql.exec("INSERT OR REPLACE INTO _x_state VALUES ('manifest', ?), ('until', ?)", JSON.stringify(m), String(Date.now() + KEEP_MS));
    return m;
  });
}

/** The current snapshot's manifest, if `id` names it. */
export function exportManifest(sql: SqlStorage, id: string): ExportManifest | null {
  sql.exec(STATE);
  const v = sql.exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'manifest'").toArray()[0]?.v;
  const m = v ? (JSON.parse(v) as ExportManifest) : null;
  return m && m.id === id ? m : null;
}

/** A value as JSON: blobs as {"$base64"}. */
function enc(v: SqlStorageValue): unknown {
  if (v instanceof ArrayBuffer) {
    const b = new Uint8Array(v);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { $base64: btoa(s) };
  }
  return v;
}
function dec(v: unknown): SqlStorageValue {
  if (v && typeof v === "object" && "$base64" in v) return Uint8Array.from(atob(String((v as { $base64: string }).$base64)), (c) => c.charCodeAt(0)).buffer;
  return v as SqlStorageValue;
}

/** What an export changes in a row on the way out: webhook secrets stay on the instance. */
function scrub(table: string, cols: string[], row: unknown[]): unknown[] {
  if (table !== "hooks") return row;
  const i = cols.indexOf("config");
  if (i < 0 || typeof row[i] !== "string") return row;
  try {
    const c = JSON.parse(row[i] as string);
    if (c && typeof c === "object" && "secret" in c) {
      delete c.secret;
      row[i] = JSON.stringify(c);
    }
  } catch {
    // not JSON: leave it
  }
  return row;
}

/** Rows of `table` after `after` (a snapshot rowid), at most PAGE_BYTES of them. */
export function exportRows(sql: SqlStorage, id: string, table: string, after: number): { columns: string[]; rows: unknown[][]; next: number | null } | null {
  const m = exportManifest(sql, id);
  const t = m?.tables.find((x) => x.name === table);
  if (!t) return null;
  const rows: unknown[][] = [];
  let bytes = 0;
  let last = after;
  let more = false;
  for (const r of sql.exec<Row>(`SELECT * FROM ${q(snap(table))} WHERE _rowid_ > ? ORDER BY _rowid_ LIMIT 5000`, after)) {
    const row = scrub(table, t.columns, t.columns.map((c) => enc(r[c])));
    const n = JSON.stringify(row).length;
    if (rows.length && bytes + n > PAGE_BYTES) {
      more = true;
      break;
    }
    rows.push(row);
    bytes += n;
    last = r._rowid_ as number;
  }
  if (!more && rows.length === 5000) more = sql.exec(`SELECT 1 FROM ${q(snap(table))} WHERE _rowid_ > ? LIMIT 1`, last).toArray().length > 0;
  return { columns: t.columns, rows, next: more ? last : null };
}

// ---- restore ----

const RSTATE = "CREATE TABLE IF NOT EXISTS _r_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)";
const RROWS = "CREATE TABLE IF NOT EXISTS _r_rows (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)";

export class RestoreError extends Error {}

/** Begin a restore of `m` into this (empty) repository. Returns the restore's id. */
export function restoreStart(storage: DurableObjectStorage, m: ExportManifest, list: readonly Migration[]): string {
  const sql = storage.sql;
  if (m?.format !== EXPORT_FORMAT) throw new RestoreError(`not a githost export this version reads (format ${m?.format ?? "?"}; this reads ${EXPORT_FORMAT})`);
  const known = new Set(list.map((x) => `${x.aspect}/${x.version}`));
  const unknown = m.migrations.filter((k) => !known.has(k));
  if (unknown.length) throw new RestoreError(`the export comes from a newer githost (migrations ${unknown.slice(0, 5).join(", ")}): upgrade this instance first`);
  for (const t of ["refs", "packs", "issues", "releases"])
    if (sql.exec(`SELECT 1 FROM ${q(t)} LIMIT 1`).toArray().length) throw new RestoreError("restore needs an empty repository: this one already has " + t);
  const id = crypto.randomUUID();
  storage.transactionSync(() => {
    restoreDrop(sql);
    sql.exec(RSTATE);
    sql.exec(RROWS);
    sql.exec("INSERT INTO _r_state VALUES ('id', ?), ('manifest', ?), ('until', ?)", id, JSON.stringify(m), String(Date.now() + KEEP_MS));
  });
  return id;
}

function restoreState(sql: SqlStorage, id: string): ExportManifest {
  sql.exec(RSTATE);
  const got = Object.fromEntries(sql.exec<{ k: string; v: string }>("SELECT k, v FROM _r_state").toArray().map((r) => [r.k, r.v]));
  if (got.id !== id) throw new RestoreError("no such restore (it may have expired: start again)");
  return JSON.parse(got.manifest) as ExportManifest;
}

/** The manifest of restore `id` (for the routes: its packs and prefixes). */
export function restoreManifest(sql: SqlStorage, id: string): ExportManifest {
  return restoreState(sql, id);
}

/** Stage a page of rows. */
export function restoreRows(sql: SqlStorage, id: string, table: string, columns: string[], rows: unknown[][]): number {
  const m = restoreState(sql, id);
  if (!m.tables.some((t) => t.name === table)) throw new RestoreError(`the export has no table ${table}`);
  const cols = JSON.stringify(columns);
  for (const r of rows) sql.exec("INSERT INTO _r_rows (tbl, cols, row) VALUES (?, ?, ?)", table, cols, JSON.stringify(r));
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
export function restoreCommit(storage: DurableObjectStorage, id: string, list: readonly Migration[], key: string): number {
  const sql = storage.sql;
  const m = restoreState(sql, id);
  return storage.transactionSync(() => {
    // This repository's identity and access, kept.
    const keepMeta = sql.exec<{ k: string; v: string }>(`SELECT k, v FROM meta WHERE k IN (${IDENTITY_META.map(() => "?").join(", ")})`, ...IDENTITY_META).toArray();
    const lastEvent = sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events").one().s ?? 0;
    const keep = Object.fromEntries(ACCESS_TABLES.map((t) => [t, { cols: columnsOf(sql, t), rows: sql.exec<Row>(`SELECT * FROM ${q(t)}`).toArray() }]));
    // An empty schema at the export's migrations.
    for (const t of userTables(sql)) sql.exec(`DROP TABLE ${q(t)}`);
    sql.exec("DROP TABLE IF EXISTS _migrations");
    sql.exec("DELETE FROM sqlite_sequence");
    const had = new Set(m.migrations);
    applyAspectMigrations(storage, list.filter((x) => had.has(`${x.aspect}/${x.version}`)));
    // The rows, by column name (a column the schema lacks is dropped; one the export lacks takes its default).
    let n = 0;
    const colsOf = new Map<string, Set<string>>();
    for (const r of sql.exec<{ tbl: string; cols: string; row: string }>("SELECT tbl, cols, row FROM _r_rows ORDER BY seq").toArray()) {
      const cols: string[] = JSON.parse(r.cols);
      const vals: unknown[] = JSON.parse(r.row);
      if (r.tbl === "sqlite_sequence") {
        sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", vals[cols.indexOf("name")] as string, vals[cols.indexOf("seq")] as number);
        continue;
      }
      if (ACCESS_TABLES.includes(r.tbl)) continue;
      if (!colsOf.has(r.tbl)) {
        const have = columnsOf(sql, r.tbl);
        // Migrations only add (expand, then contract), so a table the export had is here unless a
        // later release dropped it on purpose; anything else is a bug, and losing rows quietly is worse.
        if (!have.length) throw new RestoreError(`table ${r.tbl} doesn't exist after the export's migrations: not restoring`);
        colsOf.set(r.tbl, new Set(have));
      }
      const have = colsOf.get(r.tbl)!;
      const use = cols.map((c, i) => [c, i] as const).filter(([c]) => have.has(c));
      if (!use.length) continue;
      // OR REPLACE: a row an applied migration seeded (meta defaults) gives way to the exported one.
      sql.exec(`INSERT OR REPLACE INTO ${q(r.tbl)} (${use.map(([c]) => q(c)).join(", ")}) VALUES (${use.map(() => "?").join(", ")})`, ...use.map(([, i]) => dec(vals[i])));
      n++;
    }
    // The migrations the export predates: the upgrade path.
    applyAspectMigrations(storage, list);
    // Identity and access back.
    sql.exec(`DELETE FROM meta WHERE k IN (${IDENTITY_META.map(() => "?").join(", ")})`, ...IDENTITY_META);
    for (const r of keepMeta) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", r.k, r.v);
    // The objects were uploaded at the export's layout's paths: that is this repository's layout now.
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('r2_layout', ?)", String(m.r2_layout));
    // Event seqs keep climbing past any this repository already sent (the index drops a seq it has seen).
    sql.exec("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'repo_events'", lastEvent);
    sql.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'repo_events', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repo_events')", lastEvent);
    for (const t of ACCESS_TABLES) {
      sql.exec(`DELETE FROM ${q(t)}`);
      const have = new Set(columnsOf(sql, t));
      for (const row of keep[t].rows) {
        const cols = keep[t].cols.filter((c) => have.has(c));
        sql.exec(`INSERT INTO ${q(t)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => row[c]));
      }
    }
    // The exported visibility and protected patterns are the repository's settings.
    const access = m.tables.find((t) => t.name === "access_meta");
    if (access) {
      const r = sql.exec<{ row: string; cols: string }>("SELECT row, cols FROM _r_rows WHERE tbl = 'access_meta' LIMIT 1").toArray()[0];
      if (r) {
        const cols: string[] = JSON.parse(r.cols), vals: unknown[] = JSON.parse(r.row);
        for (const c of ["visibility", "protected", "created_at"]) if (cols.includes(c)) sql.exec(`UPDATE access_meta SET ${q(c)} = ?`, vals[cols.indexOf(c)] as SqlStorageValue);
      }
    }
    // Packs under this repository's key; nothing fans out again, webhooks wait to be switched on,
    // and the index hears every pull request afresh.
    sql.exec("UPDATE packs SET key = ? || substr(key, instr(key, '/'))", key);
    // History keeps the names it recorded, but a reference within the repository follows it to its new name.
    const full = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'full_name'").toArray()[0]?.v;
    if (full && m.repo.full_name && full !== m.repo.full_name)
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
 * packs it lists (`_x_packs`) are kept even after a repack retires them, so an export that has
 * started can always finish, however slow its client: until it's dropped or its day is up.
 */
export function pinnedUntil(sql: SqlStorage, now: number): number | null {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE name IN ('_x_state', '_x_packs')").toArray().length < 2) return null;
  const until = Number(sql.exec<{ v: string }>("SELECT v FROM _x_state WHERE k = 'until'").toArray()[0]?.v ?? 0);
  return until > now ? until : null;
}

/** The SQL condition that leaves out pinned packs (`key` is the R2 key), for pinnedUntil's answer. */
export const unpinned = (until: number | null): string => (until === null ? "1" : "key NOT IN (SELECT key FROM _x_packs)");

/** Drop a snapshot or a restore whose time is up (the Repo DO's alarm). */
export function expireExportState(sql: SqlStorage, now: number): void {
  for (const [t, drop] of [
    ["_x_state", () => exportDrop(sql)],
    ["_r_state", () => restoreDrop(sql)],
  ] as const) {
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", t).toArray().length) continue;
    const until = Number(sql.exec<{ v: string }>(`SELECT v FROM ${t} WHERE k = 'until'`).toArray()[0]?.v ?? 0);
    if (until && until < now) drop();
  }
}

/** The repository as an export describes it. */
export function exportedRepo(sql: SqlStorage, key: string, defaultBranch: string | null): ExportManifest["repo"] {
  const visibility = (() => {
    try {
      return sql.exec<{ visibility: string }>("SELECT visibility FROM access_meta LIMIT 1").toArray()[0]?.visibility ?? null;
    } catch {
      return null;
    }
  })();
  return { full_name: meta(sql, "full_name") ?? "", key, visibility, default_branch: defaultBranch };
}
