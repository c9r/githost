// The mirror: a writer DO's tables copied to its D1 read copy (program reads.md, the owner's
// backend-d1 practice). The DO's SQLite stays the source of truth; D1 carries the global reads.
//
// - Change capture: AFTER INSERT/UPDATE/DELETE triggers on each mirrored table put the row's key
//   into `mirror_outbox`, in the same transaction as the change. No write site has to remember.
//   A key changed again gets a new outbox rowid (deleted and inserted), so a drain in flight never
//   clears a change it didn't send.
// - Drain: a page of keys (≤ MIRROR_KEYS, ≤ MIRROR_BYTES of row data) → one D1 batch(): per
//   table, one upsert of the keys' current rows as one JSON parameter, and one delete of the keys
//   whose rows are gone. Then those outbox rows go. D1 always gets the DO's current row, so
//   replays and retries are harmless and D1 converges on the DO.
// - Drains run one at a time (a promise chain): the writer awaits them after its write (so the
//   copy is current when the write returns), and the alarm retries what failed or was left.
// - remirror(): every row back into the outbox, a page of keys per alarm step (a seed cursor per
//   table in `mirror_seed`, by keyset: never a whole table in one statement), drained as they go;
//   a filter's rows (one login's) at once. D1 is rebuildable from the DO (backup and restore rely
//   on it).
// - remirror({ prune: true }) also removes what D1 has and the DO doesn't (a DO recovered to an
//   earlier moment): once the outbox is empty, the alarm pages D1's keys table by table by keyset
//   (≤ MIRROR_KEYS per query), and queues the ones absent here; the drain deletes them. The cursor
//   is in `mirror_prune`, so a restart resumes it. mirrorStatus() says when it's done.
//
// Subrequests (the DO's own, never the Worker request's): one batch() per drain page, one query
// per prune page; a write drains at most MIRROR_PAGES_PER_FLUSH pages, the alarm
// MIRROR_PAGES_PER_ALARM rounds, each a drain page and, when that empties the outbox, a prune page
// (≤ 16), then re-arms. Within CEILINGS.Registry with the D1 migrations' catch-up (≤ 9, once).

import type {
  D1Database,
  D1PreparedStatement,
  DurableObjectState,
  SqlStorage,
} from "@cloudflare/workers-types";
import { SIZE_WARN_BYTES } from "./storagewatch";
import type { Migration } from "./migrate";
import outbox0001 from "../migrations/mirror/0001-outbox.sql";
import prune0003 from "../migrations/mirror/0003-prune.sql";
import seed0004 from "../migrations/mirror/0004-seed.sql";

export interface MirrorTable {
  /** Table name, the same in the DO and in D1. */
  name: string;
  /** Primary key columns. */
  key: readonly string[];
  /** Every mirrored column (key included). */
  cols: readonly string[];
  /**
   * No longer mirrored: the DO's table is gone, and D1's with it (a contract's migrations drop
   * both). Its entry stays, because the prune cursor names a table by its place in the list.
   */
  retired?: true | undefined;
  /**
   * Drained ahead of every other table's keys, so no backlog (a migration's re-queue, a remirror)
   * holds them back: a read that trusts D1's copy for something a write takes away (sign-in reads
   * identities from D1, so an unlink must reach it first).
   */
  first?: true | undefined;
}

export const MIRROR_KEYS = 500;
export const MIRROR_BYTES = 512 * 1024;
export const MIRROR_PAGES_PER_ALARM = 8;
export const MIRROR_PAGES_PER_FLUSH = 8;

export interface MirrorStatus {
  /** Keys waiting to reach D1, and one for each table still being re-sent. */
  pending: number;
  /** A prune (remirror({ prune: true })) is under way. */
  pruning: boolean;
  /** When the last prune finished (ms since the epoch): D1 then held exactly the DO's rows. */
  done_at: number | null;
}

export type RemirrorFilter = { table: string; where: string; args: unknown[] };

const keyJson = (t: MirrorTable, row: "NEW" | "OLD") =>
  `json_array(${t.key.map((k) => `${row}.${k}`).join(", ")})`;
/** `value->>0, value->>1, …` over json_each's rows. */
const pick = (n: number) =>
  Array.from({ length: n }, (_, i) => `value->>${i}`).join(", ");
const tuple = (cols: readonly string[]) =>
  cols.length === 1 ? cols[0] : `(${cols.join(", ")})`;

/**
 * The mirror's schema entries for a writer DO's migration list (src/migrate.ts), aspect "mirror":
 * v1 the outbox; v2 every existing row's key into it, once, so D1 gets rows from before the mirror
 * (local SQL, bounded by this object's rows; the alarm drains it); v3 the prune cursor; v4 the seed
 * cursors (a whole table re-sent a page at a time).
 */
export function mirrorMigrations(tables: readonly MirrorTable[]): Migration[] {
  return [
    { aspect: "mirror", version: 1, name: "outbox", sql: outbox0001 },
    {
      aspect: "mirror",
      version: 2,
      name: "seed",
      run: (st) => seed(st.sql, tables),
    },
    { aspect: "mirror", version: 3, name: "prune", sql: prune0003 },
    { aspect: "mirror", version: 4, name: "seed-cursor", sql: seed0004 },
  ];
}

function seed(
  sql: SqlStorage,
  tables: readonly MirrorTable[],
  only?: RemirrorFilter,
): number {
  let n = 0;
  for (const t of tables) {
    if (t.retired || (only !== undefined && only.table !== t.name)) continue;
    // A table a later migration makes (mirror/2 runs before it on a fresh DO): that migration
    // queues its own rows (e.g. migrations/registry/0002-repo-facts.sql).
    if (
      sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          t.name,
        )
        .toArray().length === 0
    )
      continue;
    n += sql.exec(
      `INSERT OR REPLACE INTO mirror_outbox (tbl, k) SELECT '${t.name}', json_array(${t.key.join(", ")}) FROM ${t.name} ${only !== undefined ? `WHERE ${only.where}` : ""}`,
      ...(only?.args ?? []),
    ).rowsWritten;
  }
  return n;
}

/** A key as the prune cursor holds it: the JSON array D1's `json_array(<key>)` gave. */
function keyOf(text: string): unknown[] {
  const k: unknown = JSON.parse(text);
  if (!Array.isArray(k))
    throw new Error(`mirror: prune cursor ${text} is not a key`);
  return k;
}

export class Mirror {
  private chain: Promise<unknown> = Promise.resolve();
  /** DB_*'s size after the last drain (D1's `meta.size_after`), for d1SizeCheck(). */
  private d1Bytes: number | null = null;
  private d1Warned = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly db: () => D1Database,
    private readonly tables: readonly MirrorTable[],
    /** Called before every drain (the D1 migrations, a no-op once current). */
    private readonly ready: () => Promise<unknown> = async () => {},
  ) {
    const sql = ctx.storage.sql;
    // The outbox is a migration entry (mirrorMigrations, applied before this). The triggers aren't:
    // they're derived from code (the key columns), not data, so they're recreated on every start
    // (cheap; DDL in one exec), and an upgraded object gets exactly a fresh one's (the gate's
    // upgrade suite compares them).
    // Each records a key as DELETE + INSERT, not INSERT OR REPLACE: a trigger's conflict clause
    // gives way to the firing statement's (an outer INSERT OR IGNORE would keep the old row), and
    // the new rowid is what keeps a drain in flight from clearing a change it didn't send.
    const put = (t: MirrorTable, k: string) =>
      `DELETE FROM mirror_outbox WHERE tbl = '${t.name}' AND k = ${k}; INSERT INTO mirror_outbox (tbl, k) VALUES ('${t.name}', ${k});`;
    for (const t of tables.filter((x) => !x.retired))
      sql.exec(
        (["INSERT", "UPDATE", "DELETE"] as const)
          .map((op) => {
            const name = `mirror_${t.name}_${op.toLowerCase()}`;
            // An update that changes the key moves the row: both keys go.
            const body =
              op === "INSERT"
                ? put(t, keyJson(t, "NEW"))
                : op === "DELETE"
                  ? put(t, keyJson(t, "OLD"))
                  : put(t, keyJson(t, "OLD")) + " " + put(t, keyJson(t, "NEW"));
            return `DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} AFTER ${op} ON ${t.name} BEGIN ${body} END;`;
          })
          .join("\n"),
      );
    // Keys left from before a restart (a failed drain, the seed): the alarm takes them.
    if (this.pending() > 0) void this.arm();
  }

  /** Keys waiting to reach D1, and one for each table still being re-sent (mirror_seed). */
  pending(): number {
    return this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT (SELECT count(*) FROM mirror_outbox) + (SELECT count(*) FROM mirror_seed) AS n",
      )
      .one().n;
  }

  /**
   * Drain now, after the caller's write: up to MIRROR_PAGES_PER_FLUSH pages (one batch() each).
   * Never throws: what fails or is left stays in the outbox, and the alarm takes it. Returns D1's
   * bookmark after the last write (null if none succeeded), for the response: a client that sends
   * it back reads its write.
   */
  async flush(): Promise<string | null> {
    let bookmark: string | null = null;
    for (let i = 0; i < MIRROR_PAGES_PER_FLUSH; i++) {
      const run = this.chain.then(() => this.drainPage());
      this.chain = run.catch(() => {});
      try {
        const r = await run;
        bookmark = r.bookmark ?? bookmark;
        if (r.empty) return bookmark;
      } catch (e) {
        console.error("mirror: drain failed; the alarm retries", e);
        break;
      }
    }
    await this.arm();
    return bookmark;
  }

  /**
   * The alarm's part: up to MIRROR_PAGES_PER_ALARM pages, each a drain page or, once the outbox
   * is empty, a prune page; re-arms if anything is left.
   */
  async alarm(): Promise<void> {
    for (let i = 0; i < MIRROR_PAGES_PER_ALARM; i++) {
      // A page drained (more may follow), or, with the outbox empty, a prune page.
      // A page drained; with the outbox empty, a seed page; with nothing to seed, a prune page (so a
      // prune finishes only once every table has been re-sent).
      const run = this.chain.then(async () =>
        !(await this.drainPage()).empty
          ? true
          : this.seedPage()
            ? true
            : this.prunePage(),
      );
      this.chain = run.catch(() => {});
      let more = false;
      try {
        more = await run;
      } catch (e) {
        console.error("mirror: drain or prune failed; retrying in 5 s", e);
        await this.ctx.storage.setAlarm(Date.now() + 5000);
        return;
      }
      if (!more) return;
    }
    await this.arm();
  }

  private async arm(delay = 0): Promise<void> {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + delay)
      await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  /**
   * Every row of every table (or of `only`, filtered by `where`) back into the outbox, then
   * drained by the alarm. Local SQL only (no subrequests): the outbox is the DO's own.
   */
  async remirror(only?: RemirrorFilter): Promise<number> {
    const n =
      only !== undefined
        ? seed(this.ctx.storage.sql, this.tables, only)
        : this.seedTables();
    await this.arm();
    return n;
  }

  /** A seed cursor for every mirrored table (restarting any under way): the alarm pages them. The number of tables. */
  private seedTables(): number {
    const sql = this.ctx.storage.sql;
    let n = 0;
    for (const t of this.tables) {
      if (t.retired === true) continue;
      sql.exec(
        "INSERT OR REPLACE INTO mirror_seed (tbl, after) VALUES (?, NULL)",
        t.name,
      );
      n++;
    }
    return n;
  }

  /** Whether a table is still being re-sent (mirror_seed). */
  private seeding(): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM mirror_seed LIMIT 1").toArray()
        .length > 0
    );
  }

  /**
   * One seed page: the next ≤ MIRROR_KEYS keys of the first table being re-sent, after its cursor,
   * into the outbox; the cursor moves to the last, and goes when the table is done. Local SQL only,
   * by the primary key's index. True if anything was left to seed.
   */
  private seedPage(): boolean {
    const sql = this.ctx.storage.sql;
    const cur = sql
      .exec<{ tbl: string; after: string | null }>(
        "SELECT tbl, after FROM mirror_seed ORDER BY tbl LIMIT 1",
      )
      .toArray()[0];
    if (cur === undefined) return false;
    const t = this.tables.find((x) => x.name === cur.tbl);
    const exists =
      t !== undefined &&
      t.retired !== true &&
      sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          t.name,
        )
        .toArray().length > 0;
    if (t === undefined || !exists) {
      sql.exec("DELETE FROM mirror_seed WHERE tbl = ?", cur.tbl);
      return true;
    }
    const after = cur.after === null ? null : keyOf(cur.after);
    const keys = sql
      .exec<{ k: string }>(
        `SELECT json_array(${t.key.join(", ")}) AS k FROM ${t.name}${after !== null ? ` WHERE ${tuple(t.key)} > ${tuple(t.key.map(() => "?"))}` : ""} ORDER BY ${t.key.join(", ")} LIMIT ?`,
        ...(after ?? []),
        MIRROR_KEYS,
      )
      .toArray()
      .map((r) => r.k);
    sql.exec(
      "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT ?, value FROM json_each(?)",
      t.name,
      JSON.stringify(keys),
    );
    const last = keys.at(-1);
    if (keys.length < MIRROR_KEYS || last === undefined)
      sql.exec("DELETE FROM mirror_seed WHERE tbl = ?", t.name);
    else
      sql.exec("UPDATE mirror_seed SET after = ? WHERE tbl = ?", last, t.name);
    return true;
  }

  /**
   * The post-deploy step (the writer's sync()): a flush and, once the outbox is empty, one seed
   * page and its flush. Bounded: two flushes. The caller repeats until status().pending is 0.
   */
  async syncStep(): Promise<void> {
    await this.flush();
    if (this.pending() > 0 && this.seeding() && this.outboxEmpty()) {
      this.seedPage();
      await this.flush();
    }
  }

  private outboxEmpty(): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM mirror_outbox LIMIT 1").toArray()
        .length === 0
    );
  }

  /**
   * Every row back into the outbox (as remirror()), then, alarm-driven, delete from D1 every row
   * the DO doesn't have. Returns at once; mirrorStatus() reports progress. Restarts a prune
   * already under way from the first table.
   */
  async prune(): Promise<{ queued: number }> {
    const queued = this.seedTables();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO mirror_prune (id, tbl, after, pruning, done_at) VALUES (1, 0, NULL, 1, NULL)",
    );
    await this.arm();
    return { queued };
  }

  /**
   * Log, at most once a day per wake, when this DO's D1 copy (its size after the last drain) passes
   * `limit`: D1 caps a database at 10 GB, so its split is due (program reads.md, storage audit).
   * The DO's own SQLite is warnIfLarge's (src/storagewatch.ts). No subrequest.
   */
  d1SizeCheck(
    label: string,
    now = Date.now(),
    limit = SIZE_WARN_BYTES,
  ): string | null {
    if (
      this.d1Bytes === null ||
      this.d1Bytes <= limit ||
      now - this.d1Warned < 86_400_000
    )
      return null;
    this.d1Warned = now;
    const msg = `storage: ${label}'s D1 copy holds ${this.d1Bytes} bytes (past ${limit}): plan its split`;
    console.warn(msg);
    return msg;
  }

  status(): MirrorStatus {
    const p = this.ctx.storage.sql
      .exec<{ pruning: number; done_at: number | null }>(
        "SELECT pruning, done_at FROM mirror_prune WHERE id = 1",
      )
      .toArray()[0];
    return {
      pending: this.pending(),
      pruning: p !== undefined && p.pruning !== 0,
      done_at: p?.done_at ?? null,
    };
  }

  /**
   * One prune page, with the outbox empty: the next ≤ MIRROR_KEYS of D1's keys in the cursor's
   * table, after its last key; those the DO lacks go into the outbox (the drain deletes them).
   * At the end of the last table, and with nothing left to drain, the prune is done.
   * Returns whether there is more to do.
   */
  private async prunePage(): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const cur = sql
      .exec<{ tbl: number; after: string | null }>(
        "SELECT tbl, after FROM mirror_prune WHERE id = 1 AND pruning = 1",
      )
      .toArray()[0];
    if (cur === undefined) return false;
    const t = this.tables[cur.tbl];
    if (t === undefined) {
      sql.exec(
        "UPDATE mirror_prune SET pruning = 0, done_at = ? WHERE id = 1",
        Date.now(),
      );
      return false;
    }
    if (t.retired) {
      sql.exec(
        "UPDATE mirror_prune SET tbl = tbl + 1, after = NULL WHERE id = 1",
      );
      return true;
    }
    await this.ready();
    const after = cur.after === null ? undefined : keyOf(cur.after);
    const { results } = await this.db()
      .withSession("first-primary")
      .prepare(
        `SELECT json_array(${t.key.join(", ")}) AS k FROM ${t.name} ${after !== undefined ? `WHERE ${tuple(t.key)} > ${tuple(t.key.map(() => "?"))}` : ""} ORDER BY ${t.key.join(", ")} LIMIT ?`,
      )
      .bind(...(after ?? []), MIRROR_KEYS)
      .all<{ k: string }>();
    const keys = `[${results.map((r) => r.k).join(",")}]`;
    sql.exec(
      `INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT '${t.name}', value FROM json_each(?) AS j
       WHERE NOT EXISTS (SELECT 1 FROM ${t.name} WHERE ${tuple(t.key)} = ${tuple(t.key.map((_, i) => `j.value->>${i}`))})`,
      keys,
    );
    if (results.length < MIRROR_KEYS)
      sql.exec(
        "UPDATE mirror_prune SET tbl = tbl + 1, after = NULL WHERE id = 1",
      );
    else
      sql.exec(
        "UPDATE mirror_prune SET after = ? WHERE id = 1",
        results[results.length - 1]!.k,
      );
    return true;
  }

  /** One page: read the keys' current rows, send one batch, clear what was sent. */
  private async drainPage(): Promise<{
    empty: boolean;
    bookmark: string | null;
  }> {
    const sql = this.ctx.storage.sql;
    // The `first` tables' keys, in order, then everyone's (the outbox's (tbl, k) index finds them).
    const first = this.tables
      .filter((t) => t.first === true && t.retired !== true)
      .map((t) => t.name);
    const ahead =
      first.length > 0
        ? sql
            .exec<{ n: number; tbl: string; k: string }>(
              "SELECT n, tbl, k FROM mirror_outbox WHERE tbl IN (SELECT value FROM json_each(?)) ORDER BY n LIMIT ?",
              JSON.stringify(first),
              MIRROR_KEYS,
            )
            .toArray()
        : [];
    const page =
      ahead.length > 0
        ? ahead
        : sql
            .exec<{ n: number; tbl: string; k: string }>(
              "SELECT n, tbl, k FROM mirror_outbox ORDER BY n LIMIT ?",
              MIRROR_KEYS,
            )
            .toArray();
    if (page.length === 0) return { empty: true, bookmark: null };
    await this.ready();
    // Writes go to the primary whatever the session; the session gives the write's bookmark.
    const db = this.db().withSession("first-primary");
    const stmts: D1PreparedStatement[] = [];
    const sent: number[] = [];
    let bytes = 0;
    // Keys of a table no longer mirrored (left from before its contract) have nowhere to go.
    const mirrored = new Set(
      this.tables.filter((t) => !t.retired).map((t) => t.name),
    );
    for (const r of page) if (!mirrored.has(r.tbl)) sent.push(r.n);
    for (const t of this.tables) {
      if (t.retired) continue;
      const mine = page.filter((r) => r.tbl === t.name);
      if (mine.length === 0) continue;
      // The keys' current rows, as JSON arrays in column order, with their size.
      const rows = sql
        .exec<{ k: string; row: string }>(
          `SELECT json_array(${t.key.join(", ")}) AS k, json_array(${t.cols.join(", ")}) AS row FROM ${t.name}
           WHERE ${tuple(t.key)} IN (SELECT ${pick(t.key.length)} FROM json_each(?))`,
          `[${mine.map((r) => r.k).join(",")}]`,
        )
        .toArray();
      const live = new Map(rows.map((r) => [r.k, r.row]));
      const up: string[] = [];
      const gone: string[] = [];
      for (const r of mine) {
        const row = live.get(r.k);
        // Always at least one key per drain, however big its row.
        if (
          sent.length > 0 &&
          bytes + (row?.length ?? r.k.length) > MIRROR_BYTES
        )
          break;
        bytes += row?.length ?? r.k.length;
        sent.push(r.n);
        if (row === undefined) gone.push(r.k);
        else up.push(row);
      }
      if (up.length > 0)
        stmts.push(
          db
            .prepare(
              `INSERT OR REPLACE INTO ${t.name} (${t.cols.join(", ")}) SELECT ${pick(t.cols.length)} FROM json_each(?)`,
            )
            .bind(`[${up.join(",")}]`),
        );
      if (gone.length > 0)
        stmts.push(
          db
            .prepare(
              `DELETE FROM ${t.name} WHERE ${tuple(t.key)} IN (SELECT ${pick(t.key.length)} FROM json_each(?))`,
            )
            .bind(`[${gone.join(",")}]`),
        );
      if (bytes > MIRROR_BYTES) break;
    }
    if (stmts.length > 0)
      this.d1Bytes =
        (await db.batch(stmts)).at(-1)?.meta.size_after ?? this.d1Bytes;
    // Only the outbox rows read here: a key changed again meanwhile has a newer row, and stays.
    sql.exec(
      "DELETE FROM mirror_outbox WHERE n IN (SELECT value FROM json_each(?))",
      JSON.stringify(sent),
    );
    return {
      // A page of the `first` tables' keys is never the last: everyone else's may wait behind it.
      empty:
        ahead.length === 0 &&
        sent.length === page.length &&
        page.length < MIRROR_KEYS,
      bookmark: db.getBookmark(),
    };
  }
}
