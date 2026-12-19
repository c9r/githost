// A restore's staging and commit (design/export-restore.md, "Restore: the plan"), after main's
// restoreStart, restoreRows and restoreCommit. Staging lives in `_r_*` tables made at the start, so
// no migration names them, and none of it is the repository's until the commit.
//
// An export restores on the githost version that wrote it or any later one: the way back from an
// upgrade is a backup taken before it, restored with the code that runs now. Each aspect it restores
// is built at the export's own migrations, takes the rows, and is then brought up to this githost's
// as any object is on its next start (migrations are schema, not data, and run over a populated
// object: docs/selfhost/upgrading.md). An export naming a migration this githost doesn't know comes
// from a newer one and is refused. An aspect that's gone keeps its migrations, ending in one that
// drops its tables (retired-migrations.ts), so an export from before the drop is built, filled and
// then dropped like any other older one. The commit, in one transaction: each
// aspect that owns an exported table is rebuilt (its tables dropped, its migrations applied), and the
// staged rows put in by column name. The aspects that own no exported table (the actor queue,
// replication's outbox, stored, the export's own) aren't touched: they hold this repository's work in
// flight. The repository's row keeps this repository's identity and takes the export's settings.
import * as EventsSql from "../events/events-sql.ts";
import { SLOTS } from "../replication/replication-ops.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import { applyAspectMigrations, appliedMigrations } from "@githost/lib/migrate";
import { PEOPLE, SEQUENCES, type IdKind } from "./export.ts";

/** What a restore keeps of the manifest the client sent: what it checks and what it moves. */
interface RestoreManifest {
  readonly format: number;
  readonly repo: {
    readonly id: number;
    readonly full_name: string;
    readonly visibility: string | null;
  };
  readonly migrations: readonly string[];
  readonly tables: readonly {
    readonly name: string;
    readonly ids: Readonly<Record<string, IdKind>>;
  }[];
  readonly packs: readonly { readonly key: string; readonly bytes: number }[];
  readonly prefixes: readonly string[];
}

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const TABLES = [
  "CREATE TABLE IF NOT EXISTS _r_state (restore_id TEXT PRIMARY KEY, manifest TEXT NOT NULL, until INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_people (source INTEGER PRIMARY KEY, target INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_rows (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_uploads (upload_id TEXT PRIMARY KEY, r2_upload TEXT NOT NULL, key TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _r_objects (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL)",
];

/** Drop any restore's staging. */
function drop(sql: SqlStorage): void {
  for (const t of [
    "_r_state",
    "_r_people",
    "_r_rows",
    "_r_uploads",
    "_r_objects",
  ])
    sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
}

/** Begin restore `id` of `m`, replacing any staging: the caller's transaction. */
function insert(
  sql: SqlStorage,
  id: string,
  m: RestoreManifest,
  until: number,
): void {
  drop(sql);
  for (const t of TABLES) sql.exec(t);
  sql.exec(
    "INSERT INTO _r_state (restore_id, manifest, until) VALUES (?, ?, ?)",
    id,
    JSON.stringify(m),
    until,
  );
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isValues = (v: unknown): v is readonly unknown[] => Array.isArray(v);

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const ID_KINDS = new Set(["account", "repo", "network"]);

function isIds(v: unknown): v is Record<string, IdKind> {
  return (
    isObject(v) &&
    Object.values(v).every((k) => typeof k === "string" && ID_KINDS.has(k))
  );
}

/**
 * `v` as a manifest a restore reads, or a reason it isn't one: the format first, then the shape
 * (B-6). Only what a restore reads is kept.
 */
function restorable(v: unknown, format: number): RestoreManifest | string {
  if (!isObject(v)) return "the manifest isn't an export's";
  if (v.format !== format)
    return `the export's format is ${typeof v.format === "number" ? String(v.format) : "unknown"}; this githost restores format ${String(format)}`;
  const repo = v.repo;
  const tables = v.tables;
  const packs = v.packs;
  if (
    !isObject(repo) ||
    typeof repo.id !== "number" ||
    typeof repo.full_name !== "string" ||
    !isStrings(v.migrations) ||
    !isStrings(v.prefixes) ||
    !Array.isArray(tables) ||
    !Array.isArray(packs)
  )
    return "the manifest isn't an export's: repo, migrations, tables, packs and prefixes are as an export writes them";
  const kept: RestoreManifest["tables"][number][] = [];
  for (const t of tables) {
    if (!isObject(t) || typeof t.name !== "string" || !isIds(t.ids))
      return "the manifest's tables are each {name, columns, rows, ids}";
    // Rows its own githost had no name for: there's no table here to put them in, so they stay in the copy.
    if (t.unknown === true) continue;
    kept.push({ name: t.name, ids: t.ids });
  }
  const keptPacks: RestoreManifest["packs"][number][] = [];
  for (const p of packs) {
    if (
      !isObject(p) ||
      typeof p.key !== "string" ||
      typeof p.bytes !== "number"
    )
      return "the manifest's packs are each {key, r2, bytes, objects}";
    keptPacks.push({ key: p.key, bytes: p.bytes });
  }
  return {
    format,
    repo: {
      id: repo.id,
      full_name: repo.full_name,
      visibility: typeof repo.visibility === "string" ? repo.visibility : null,
    },
    migrations: v.migrations,
    tables: kept,
    packs: keptPacks,
    prefixes: v.prefixes,
  };
}

const keyOf = (x: Migration): string => x.aspect + "/" + String(x.version);

/** The exported tables a restore puts rows in: all but the export's own. */
const restoredTables = (m: Pick<RestoreManifest, "tables">): string[] =>
  m.tables.map((t) => t.name).filter((t) => t !== PEOPLE && t !== SEQUENCES);

/**
 * Why this repository can't take `m`, or undefined. The export is from this githost or an older
 * one: every migration it names is this githost's (one that isn't is newer). Each aspect it restores is at a run of its first migrations, as an object of an older
 * githost would be, so it can be built there and brought forward. And the repository is empty.
 */
function refusal(
  sql: SqlStorage,
  m: RestoreManifest,
  list: readonly Migration[],
): string | undefined {
  const version = versionRefusal(m, list);
  if (version !== undefined) return version;
  for (const t of ["refs", "packs", "issues", "releases"])
    if (sql.exec(`SELECT 1 FROM ${q(t)} LIMIT 1`).toArray().length > 0)
      return "a restore needs an empty repository; this one has " + t;
  return undefined;
}

/** Why no object of this githost's migrations can take an export of `m`'s, or undefined. */
function versionRefusal(
  m: Pick<RestoreManifest, "migrations" | "tables">,
  list: readonly Migration[],
): string | undefined {
  const known = new Set(list.map(keyOf));
  const unknown = m.migrations.filter((k) => !known.has(k));
  if (unknown.length > 0)
    return (
      "the export comes from a newer githost (migrations " +
      unknown.slice(0, 5).join(", ") +
      "): restore it on that version or a later one"
    );
  const owner = owners(list);
  const had = new Set(m.migrations);
  for (const a of new Set(restoredTables(m).map((t) => owner.get(t)))) {
    if (a === undefined) continue; // commit's refusal: no migration makes the table
    const mine = list.filter((x) => x.aspect === a).map(keyOf);
    const at = mine.findIndex((k) => !had.has(k));
    const skipped =
      at === -1 ? [] : mine.slice(at + 1).filter((k) => had.has(k));
    if (at === 0 || skipped.length > 0)
      return (
        "the export's migrations of " +
        a +
        (at === 0
          ? " are missing, though it has the aspect's tables"
          : " skip " + (mine[at] ?? "") + " yet name " + skipped.join(", ")) +
        ": no githost wrote it"
      );
  }
  return undefined;
}

/** Restore `id`'s manifest, if `id` names the one staged. */
function select(
  sql: SqlStorage,
  id: string,
): { manifest: RestoreManifest; until: number } | undefined {
  if (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_r_state'",
      )
      .toArray().length === 0
  )
    return undefined;
  const [row] = sql
    .exec<{ manifest: string; until: number }>(
      "SELECT manifest, until FROM _r_state WHERE restore_id = ?",
      id,
    )
    .toArray();
  if (row === undefined) return undefined;
  const parsed: unknown = JSON.parse(row.manifest);
  const m = restorable(
    parsed,
    isObject(parsed) && typeof parsed.format === "number" ? parsed.format : -1,
  );
  return typeof m === "string" ? undefined : { manifest: m, until: row.until };
}

/** The people map: source ids to this instance's. */
function insertPeople(
  sql: SqlStorage,
  pairs: readonly (readonly [number, number])[],
): void {
  for (const [source, target] of pairs)
    sql.exec(
      "INSERT OR REPLACE INTO _r_people (source, target) VALUES (?, ?)",
      source,
      target,
    );
}

/** The people map as staged so far: source ids to this instance's. */
function selectPeople(sql: SqlStorage): Map<number, number> {
  return new Map(
    sql
      .exec<{ source: number; target: number }>(
        "SELECT source, target FROM _r_people",
      )
      .toArray()
      .map((r) => [r.source, r.target]),
  );
}

function insertRows(
  sql: SqlStorage,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): void {
  const cols = JSON.stringify(columns);
  for (const r of rows)
    sql.exec(
      "INSERT INTO _r_rows (tbl, cols, row) VALUES (?, ?, ?)",
      table,
      cols,
      JSON.stringify(r),
    );
}

/** A multipart upload this restore started: its handle, R2's id for it, and its key. */
function insertUpload(
  sql: SqlStorage,
  uploadId: string,
  r2Upload: string,
  key: string,
): void {
  sql.exec(
    "INSERT INTO _r_uploads (upload_id, r2_upload, key) VALUES (?, ?, ?)",
    uploadId,
    r2Upload,
    key,
  );
}

/** The upload by its handle, if this restore started it and it isn't complete. */
function selectUpload(
  sql: SqlStorage,
  uploadId: string,
): { r2Upload: string; key: string } | undefined {
  const [row] = sql
    .exec<{ r2_upload: string; key: string }>(
      "SELECT r2_upload, key FROM _r_uploads WHERE upload_id = ?",
      uploadId,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { r2Upload: row.r2_upload, key: row.key };
}

/** An object stored for the restore, whole or completed: its bytes count toward the reservation. */
function insertObject(
  sql: SqlStorage,
  key: string,
  bytes: number,
  uploadId?: string,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO _r_objects (key, bytes) VALUES (?, ?)",
    key,
    bytes,
  );
  if (uploadId !== undefined)
    sql.exec("DELETE FROM _r_uploads WHERE upload_id = ?", uploadId);
}

/** The staging's multipart uploads still open, at most `limit`; none when nothing is staged. */
function selectOpenUploads(
  sql: SqlStorage,
  limit: number,
): { r2Upload: string; key: string }[] {
  const staged =
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_r_uploads'",
      )
      .one().n > 0;
  if (!staged) return [];
  return sql
    .exec<{ r2_upload: string; key: string }>(
      "SELECT r2_upload, key FROM _r_uploads ORDER BY upload_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ r2Upload: r.r2_upload, key: r.key }));
}

/** The bytes the restore stored in R2: what its commit reserves at the payer. */
function selectBytes(sql: SqlStorage): number {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT COALESCE(SUM(bytes), 0) AS n FROM _r_objects",
      )
      .toArray()[0]?.n ?? 0
  );
}

/** A staged value back as SQL takes it: a blob from its {"$base64"}. */
function decode(v: unknown): SqlStorageValue {
  if (isObject(v) && typeof v.$base64 === "string")
    return Uint8Array.from(atob(v.$base64), (c) => c.charCodeAt(0)).buffer;
  if (v === null || typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return JSON.stringify(v);
}

function columnsOf(sql: SqlStorage, t: string): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", t)
    .toArray()
    .map((c) => c.name);
}

/** The repository's row takes these of the export's; its identity and visibility stay this one's. */
const REPO_SETTINGS = [
  "description",
  "homepage",
  "default_branch",
  "settings",
  "created_at",
];

const CREATES =
  /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|\bRENAME\s+TO\s+["`]?(\w+)/gi;

/**
 * Each table's aspect, by the migrations that make it (a CREATE TABLE or a RENAME TO), in the
 * order they first appear. Comments are stripped first, so a table a comment names isn't claimed.
 */
function owners(list: readonly Migration[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of list) {
    if (!("sql" in x)) continue;
    const text = x.sql.replace(/--[^\n]*/g, "");
    for (const match of text.matchAll(CREATES)) {
      const t = match[1] ?? match[2];
      if (t !== undefined && !out.has(t)) out.set(t, x.aspect);
    }
  }
  return out;
}

const CHANGES =
  /\b(?:(?:ALTER|DROP)\s+TABLE\s+(?:IF\s+EXISTS\s+)?|CREATE\s+(?:UNIQUE\s+)?INDEX\s+[^;]*?\bON\s+|CREATE\s+TRIGGER\s+[^;]*?\bON\s+|UPDATE\s+(?:OR\s+\w+\s+)?(?=\S+\s+SET\b)|DELETE\s+FROM\s+|(?:INSERT|REPLACE)\s+(?:OR\s+\w+\s+)?INTO\s+)["`]?(\w+)/gi;
/** What a trigger writes, it writes as rows change: its aspect doesn't change those tables itself. */
const TRIGGER_BODY = /\bBEGIN\b[\s\S]*?;\s*END\s*;/gi;
const RENAMED =
  /\bALTER\s+TABLE\s+["`]?(\w+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)/gi;

/**
 * The aspects that only change tables of `rebuilt`'s, or their rows, making none that lasts
 * (cancel-why's columns of ci_runs): what they did goes when the table is dropped, so they're rebuilt
 * with it. Such an aspect changes the tables of one other aspect only, since rebuilding it applies
 * all of it again.
 */
function changers(
  list: readonly Migration[],
  owner: ReadonlyMap<string, string>,
  rebuilt: ReadonlySet<string>,
): Set<string> {
  const texts = list.flatMap((x) =>
    "sql" in x
      ? [
          [
            x.aspect,
            x.sql.replace(/--[^\n]*/g, "").replace(TRIGGER_BODY, ""),
          ] as const,
        ]
      : [],
  );
  // A copy made to take a table's place isn't a table of its own.
  const copies = new Set(
    texts.flatMap(([, text]) =>
      [...text.matchAll(RENAMED)].map(([, from = ""]) => from),
    ),
  );
  const makers = new Set(
    [...owner].filter(([t]) => !copies.has(t)).map(([, a]) => a),
  );
  const out = new Set<string>();
  for (const [aspect, text] of texts) {
    if (makers.has(aspect)) continue;
    for (const match of text.matchAll(CHANGES)) {
      const a = owner.get(match[1] ?? "");
      if (a !== undefined && rebuilt.has(a)) out.add(aspect);
    }
  }
  return out;
}

/** The staged rows in the order they came, read a batch at a time: a whole export's are more than an object's memory. */
function* stagedRows(
  sql: SqlStorage,
): Generator<{ tbl: string; cols: string; row: string }> {
  for (let after = 0; ;) {
    const batch = sql
      .exec<{ seq: number; tbl: string; cols: string; row: string }>(
        "SELECT seq, tbl, cols, row FROM _r_rows WHERE seq > ? ORDER BY seq LIMIT 500",
        after,
      )
      .toArray();
    yield* batch;
    const last = batch.at(-1);
    if (last === undefined) return;
    after = last.seq;
  }
}

/**
 * Put the staged rows into `tables`, by column name, and the counters of their ids: the caller's
 * transaction. Returns how many. Throws for a table that doesn't exist at the migrations applied.
 */
function putRows(sql: SqlStorage, tables: readonly string[]): number {
  const have = new Map<string, Set<string>>();
  for (const t of tables) {
    const cols = columnsOf(sql, t);
    if (cols.length === 0)
      throw new Error(
        `restore: table ${t} doesn't exist at the export's migrations`,
      );
    have.set(t, new Set(cols));
  }
  // Rows go in table by table, as the export lists them, so a row can come before the one it
  // references (an asset before its release). References are checked once all are in: selectDangling.
  sql.exec("PRAGMA defer_foreign_keys = ON");
  let n = 0;
  for (const r of stagedRows(sql)) {
    const cols: unknown = JSON.parse(r.cols);
    const vals: unknown = JSON.parse(r.row);
    if (!isStrings(cols) || !isValues(vals)) continue;
    if (r.tbl === SEQUENCES) {
      const name = vals[cols.indexOf("name")];
      const seq = vals[cols.indexOf("seq")];
      if (typeof name !== "string" || typeof seq !== "number") continue;
      // A counter only climbs: past the export's ids, and past any this repository used already.
      sql.exec(
        "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?",
        seq,
        name,
      );
      sql.exec(
        "INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
        name,
        seq,
        name,
      );
      continue;
    }
    const known = have.get(r.tbl);
    if (known === undefined) continue;
    const use = cols
      .map((c, i) => [c, i] as const)
      .filter(([c]) => known.has(c));
    if (use.length === 0) continue;
    sql.exec(
      `INSERT OR REPLACE INTO ${q(r.tbl)} (${use.map(([c]) => q(c)).join(", ")}) VALUES (${use.map(() => "?").join(", ")})`,
      ...use.map(([, i]) => decode(vals[i])),
    );
    n++;
  }
  return n;
}

/**
 * Make the staged rows the repository's: the caller's transaction (nested transactions are
 * savepoints). Returns the rows restored. Each rebuilt aspect is made at the export's migrations,
 * takes its rows, and is then brought up to this githost's (refusal() checked the export's are a run
 * of each one's first). Throws on an exported table no migration makes, or that doesn't exist at the
 * export's versions: a bug, or an aspect removed without keeping its list (retired-migrations.ts),
 * and restoring the rest quietly would be worse.
 */
function commit(
  storage: DurableObjectStorage,
  m: RestoreManifest,
  targetKey: string,
  list: readonly Migration[],
): number {
  const sql = storage.sql;
  const tables = restoredTables(m);
  const owner = owners(list);
  const rebuilt = new Set<string>();
  for (const t of tables) {
    const a = owner.get(t);
    if (a === undefined)
      throw new Error(`restore: no migration makes table ${t}`);
    rebuilt.add(a);
  }
  for (const a of changers(list, owner, rebuilt)) rebuilt.add(a);
  // What stays this repository's: its identity, and its events' numbering.
  const [identity] = sql
    .exec<Record<string, SqlStorageValue>>("SELECT * FROM repo")
    .toArray();
  const lastEvent = EventsSql.nextSeq(sql) - 1;
  // The rebuilt aspects' tables, newest first (a table made later may name an earlier one).
  for (const t of [...owner.keys()].reverse())
    if (rebuilt.has(owner.get(t) ?? ""))
      sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
  sql.exec(
    "DELETE FROM _migrations WHERE aspect IN (SELECT value FROM json_each(?))",
    JSON.stringify([...rebuilt]),
  );
  // The rebuilt aspects as the export's githost had them: its migrations of them, in this list's order.
  const had = new Set(m.migrations);
  applyAspectMigrations(
    storage,
    list.filter((x) => rebuilt.has(x.aspect) && had.has(keyOf(x))),
  );
  const n = putRows(sql, tables);
  // Up to this githost's, as the object would have come on its next start had it never left.
  applyAspectMigrations(
    storage,
    list.filter((x) => rebuilt.has(x.aspect)),
  );
  // The repository's identity back: everything but the settings it took from the export.
  if (identity !== undefined) {
    const cols = new Set(columnsOf(sql, "repo"));
    const keep = Object.entries(identity).filter(
      ([c]) => cols.has(c) && !REPO_SETTINGS.includes(c),
    );
    // Put in whole, never by an update: the export's owner and visibility were never this
    // repository's, and the audit log (repo/0002) would say they changed.
    const row = Object.entries({
      ...sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM repo")
        .toArray()[0],
      ...Object.fromEntries(keep),
    });
    sql.exec("DELETE FROM repo");
    sql.exec(
      `INSERT INTO repo (${row.map(([c]) => q(c)).join(", ")}) VALUES (${row.map(() => "?").join(", ")})`,
      ...row.map(([, v]) => v),
    );
  }
  // Event numbers climb past any this repository recorded already.
  sql.exec(
    "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'repo_events'",
    lastEvent,
  );
  sql.exec(
    "INSERT INTO sqlite_sequence (name, seq) SELECT 'repo_events', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repo_events')",
    lastEvent,
  );
  // The restored events were never this repository's to send: its fan-out starts past them.
  sql.exec(
    "INSERT INTO stream_fanout (id, done) SELECT 1, COALESCE(MAX(seq), 0) * ? + ? - 1 FROM repo_events WHERE true " +
      "ON CONFLICT (id) DO UPDATE SET done = MAX(done, excluded.done)",
    SLOTS,
    SLOTS,
  );
  // Packs under this repository's key, as the objects were uploaded.
  const rekey = (k: string): string => targetKey + k.slice(k.indexOf("/"));
  for (const p of sql
    .exec<{ seq: number; key: string; merged: string | null }>(
      "SELECT seq, key, merged FROM packs",
    )
    .toArray())
    sql.exec(
      "UPDATE packs SET key = ?, merged = ? WHERE seq = ?",
      rekey(p.key),
      p.merged === null ? null : p.merged.split(",").map(rekey).join(","),
      p.seq,
    );
  // Work the source had in flight doesn't run here: runs end cancelled, uploads that never
  // finished go, and an automatic merge waits for someone here to ask for it again.
  sql.exec(
    "UPDATE ci_checks SET status = 'completed', conclusion = 'cancelled' WHERE kind = 'job' AND status <> 'completed'",
  );
  sql.exec(
    "UPDATE ci_runs SET status = 'completed', conclusion = 'cancelled' WHERE status <> 'completed'",
  );
  sql.exec("DELETE FROM release_assets WHERE state = 'uploading'");
  sql.exec("DELETE FROM auto_merge");
  drop(sql);
  return n;
}

/**
 * A table with a row that references one that isn't there, or undefined: asked in commit's
 * transaction, since SQLite checks the deferred references only when the outermost one ends, which
 * in a Durable Object is after our code has answered.
 */
function selectDangling(sql: SqlStorage): string | undefined {
  return sql.exec<{ table: string }>("PRAGMA foreign_key_check").toArray().at(0)
    ?.table;
}

/** How far back publishable looks for the restore: its read stays bounded however long the log is. */
const PUBLISH_WITHIN = 1_000;

/**
 * Whether a restore made this repository, for an administrator, rather than its owner: read before the
 * commit, which puts the export's log in place of its own.
 */
function madeByRestore(sql: SqlStorage): boolean {
  const first = sql
    .exec<{ type: string; restored: number }>(
      "SELECT type, json_extract(payload, '$.restore') IS 1 AS restored FROM repo_events WHERE type != 'stream.put' ORDER BY seq LIMIT 1",
    )
    .toArray()[0];
  return first?.type === "repo.created" && first.restored === 1;
}

/**
 * Whether a restore brought this repository from a backup that had it public, and nobody has acted in
 * it since: what someone adds to a private repository stays private until they say otherwise. A push
 * or a release counts whoever made it, since a caller with no account is recorded as no one. The
 * restore's own later steps (its collaborators, its teams, its wiki) record nothing here. Past
 * PUBLISH_WITHIN events it isn't.
 */
function publishable(sql: SqlStorage): boolean {
  const last = sql
    .exec<{ restored: number; was: string | null }>(
      "SELECT type = 'repo.edited' AND json_extract(payload, '$.restore') IS 1 AS restored, " +
        "json_extract(payload, '$.visibilityWas') AS was FROM repo_events " +
        "WHERE seq > (SELECT MAX(seq) FROM repo_events) - ? AND (actor_id IS NOT NULL OR " +
        "type IN ('repo.transferred', 'refs.pushed') OR type LIKE 'releases.%' OR (type = 'repo.edited' AND " +
        "(json_extract(payload, '$.restore') IS 1 OR " +
        "json_extract(payload, '$.visibilityFrom') IS NOT NULL))) ORDER BY seq DESC LIMIT 1",
      PUBLISH_WITHIN,
    )
    .toArray()[0];
  return last?.restored === 1 && last.was === "public";
}

/** The applied migrations, for a restore's refusal check. */
const applied = (sql: SqlStorage): Set<string> => appliedMigrations(sql);

export type { RestoreManifest as Manifest };
export {
  applied,
  changers,
  commit,
  drop,
  insert,
  insertObject,
  insertPeople,
  insertRows,
  insertUpload,
  madeByRestore,
  owners,
  publishable,
  putRows,
  refusal,
  restorable,
  restoredTables,
  versionRefusal,
  select,
  selectBytes,
  selectDangling,
  selectOpenUploads,
  selectPeople,
  selectUpload,
};
