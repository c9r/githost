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
// - remirror(): every row (or a filter's) back into the outbox, drained a page per alarm step;
//   D1 is rebuildable from the DO (backup and restore rely on it).
//
// Subrequests (the DO's own, never the Worker request's): one batch() per drain page; a write
// drains at most MIRROR_PAGES_PER_FLUSH pages, the alarm MIRROR_PAGES_PER_ALARM, then re-arms.

import type { Migration } from "./migrate";
import outbox0001 from "../migrations/mirror/0001-outbox.sql";

export interface MirrorTable {
  /** Table name, the same in the DO and in D1. */
  name: string;
  /** Primary key columns. */
  key: readonly string[];
  /** Every mirrored column (key included). */
  cols: readonly string[];
}

export const MIRROR_KEYS = 500;
export const MIRROR_BYTES = 512 * 1024;
export const MIRROR_PAGES_PER_ALARM = 8;
export const MIRROR_PAGES_PER_FLUSH = 8;

const keyJson = (t: MirrorTable, row: "NEW" | "OLD") => `json_array(${t.key.map((k) => `${row}.${k}`).join(", ")})`;
/** `value->>0, value->>1, …` over json_each's rows. */
const pick = (n: number) => Array.from({ length: n }, (_, i) => `value->>${i}`).join(", ");
const tuple = (cols: readonly string[]) => (cols.length === 1 ? cols[0] : `(${cols.join(", ")})`);

/**
 * The mirror's schema entries for a writer DO's migration list (src/migrate.ts), aspect "mirror":
 * v1 the outbox; v2 every existing row's key into it, once, so D1 gets rows from before the mirror
 * (local SQL, bounded by this object's rows; the alarm drains it).
 */
export function mirrorMigrations(tables: readonly MirrorTable[]): Migration[] {
  return [
    { aspect: "mirror", version: 1, name: "outbox", sql: outbox0001 },
    { aspect: "mirror", version: 2, name: "seed", run: (st) => seed(st.sql, tables) },
  ];
}

function seed(sql: SqlStorage, tables: readonly MirrorTable[], only?: { table: string; where: string; args: unknown[] }): number {
  let n = 0;
  for (const t of tables) {
    if (only && only.table !== t.name) continue;
    n += sql.exec(
      `INSERT OR REPLACE INTO mirror_outbox (tbl, k) SELECT '${t.name}', json_array(${t.key.join(", ")}) FROM ${t.name} ${only ? `WHERE ${only.where}` : ""}`,
      ...(only?.args ?? []),
    ).rowsWritten;
  }
  return n;
}

export class Mirror {
  private chain: Promise<unknown> = Promise.resolve();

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
    for (const t of tables)
      sql.exec(
        (["INSERT", "UPDATE", "DELETE"] as const)
          .map((op) => {
            const name = `mirror_${t.name}_${op.toLowerCase()}`;
            // An update that changes the key moves the row: both keys go.
            const body = op === "INSERT" ? put(t, keyJson(t, "NEW")) : op === "DELETE" ? put(t, keyJson(t, "OLD")) : put(t, keyJson(t, "OLD")) + " " + put(t, keyJson(t, "NEW"));
            return `DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} AFTER ${op} ON ${t.name} BEGIN ${body} END;`;
          })
          .join("\n"),
      );
    // Keys left from before a restart (a failed drain, the seed): the alarm takes them.
    if (this.pending()) void this.arm();
  }

  /** Keys waiting to reach D1. */
  pending(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM mirror_outbox").one().n;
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

  /** The alarm's part: up to MIRROR_PAGES_PER_ALARM pages; re-arms if anything is left. */
  async alarm(): Promise<void> {
    for (let i = 0; i < MIRROR_PAGES_PER_ALARM; i++) {
      const run = this.chain.then(() => this.drainPage());
      this.chain = run.catch(() => {});
      let empty = false;
      try {
        empty = (await run).empty;
      } catch (e) {
        console.error("mirror: drain failed; retrying in 5 s", e);
        await this.ctx.storage.setAlarm(Date.now() + 5000);
        return;
      }
      if (empty) return;
    }
    await this.arm();
  }

  private async arm(delay = 0): Promise<void> {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + delay) await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  /**
   * Every row of every table (or of `only`, filtered by `where`) back into the outbox, then
   * drained by the alarm. Local SQL only (no subrequests): the outbox is the DO's own.
   */
  async remirror(only?: { table: string; where: string; args: unknown[] }): Promise<number> {
    const n = seed(this.ctx.storage.sql, this.tables, only);
    await this.arm();
    return n;
  }

  /** One page: read the keys' current rows, send one batch, clear what was sent. */
  private async drainPage(): Promise<{ empty: boolean; bookmark: string | null }> {
    const sql = this.ctx.storage.sql;
    const page = sql.exec<{ n: number; tbl: string; k: string }>("SELECT n, tbl, k FROM mirror_outbox ORDER BY n LIMIT ?", MIRROR_KEYS).toArray();
    if (!page.length) return { empty: true, bookmark: null };
    await this.ready();
    // Writes go to the primary whatever the session; the session gives the write's bookmark.
    const db = this.db().withSession("first-primary");
    const stmts: D1PreparedStatement[] = [];
    const sent: number[] = [];
    let bytes = 0;
    for (const t of this.tables) {
      const mine = page.filter((r) => r.tbl === t.name);
      if (!mine.length) continue;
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
        if (sent.length && bytes + (row?.length ?? r.k.length) > MIRROR_BYTES) break;
        bytes += row?.length ?? r.k.length;
        sent.push(r.n);
        if (row === undefined) gone.push(r.k);
        else up.push(row);
      }
      if (up.length)
        stmts.push(
          db
            .prepare(`INSERT OR REPLACE INTO ${t.name} (${t.cols.join(", ")}) SELECT ${pick(t.cols.length)} FROM json_each(?)`)
            .bind(`[${up.join(",")}]`),
        );
      if (gone.length)
        stmts.push(db.prepare(`DELETE FROM ${t.name} WHERE ${tuple(t.key)} IN (SELECT ${pick(t.key.length)} FROM json_each(?))`).bind(`[${gone.join(",")}]`));
      if (bytes > MIRROR_BYTES) break;
    }
    if (stmts.length) await db.batch(stmts);
    // Only the outbox rows read here: a key changed again meanwhile has a newer row, and stays.
    sql.exec("DELETE FROM mirror_outbox WHERE n IN (SELECT value FROM json_each(?))", JSON.stringify(sent));
    return { empty: sent.length === page.length && page.length < MIRROR_KEYS, bookmark: db.getBookmark() };
  }
}
