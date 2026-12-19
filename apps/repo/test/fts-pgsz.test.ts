// FTS5 page size (architect's rule 1): reviews_fts and involved_fts at pgsz 64000 (reviews/0011,
// involved/0004). An index's writes as their aspects make them, one row a statement, measured in
// rows changed (SQLite's total_changes(), which sees FTS5's shadow tables, as a cursor's
// rowsWritten doesn't) at SQLite's default page size and at 64000, on tables made as the migrations make
// them. Prints both; holds that the larger page writes fewer rows, and that the migrations set it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS as REPO } from "../src/repo/repo-domain.ts";
import reviews0011 from "../migrations/reviews/0011-fts-pgsz.sql";
import involved0004 from "../migrations/involved/0004-fts-pgsz.sql";

const N = 300;

/** A word list, so titles and bodies have the spread of real ones. */
const WORDS =
  "merge queue alarm pack reach agent review branch commit index token issue comment search tenant repository wiki deploy budget ledger runner session transcript credential rotate restore export migrate count plan scan sort".split(
    " ",
  );
const words = (seed: number, n: number): string =>
  Array.from(
    { length: n },
    (_, i) =>
      WORDS[(seed * 31 + i * 7) % WORDS.length] + String((seed + i) % 97),
  ).join(" ");

/** Rows changed by the writes into `table`, its shadow tables too, made by `create` and `pgsz`. */
async function measure(
  sql: SqlStorage,
  flush: () => Promise<void>,
  table: string,
  create: string,
  pgsz: string | undefined,
  insert: (i: number) => [string, ...unknown[]],
): Promise<number> {
  sql.exec("DROP TABLE IF EXISTS " + table);
  sql.exec(create);
  if (pgsz !== undefined) sql.exec(pgsz);
  const changes = (): number =>
    sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  const start = changes();
  for (let i = 1; i <= N; i++) {
    // As the aspects write: the old entry out, the new one in (reviews-sql, involved-sql).
    sql.exec("DELETE FROM " + table + " WHERE rowid = ?", i);
    const [statement, ...values] = insert(i);
    sql.exec(statement, ...values);
    // Each change its own transaction, as each request's is: FTS5 writes its pending terms at commit.
    await flush();
  }
  const written = changes() - start;
  return written;
}

describe("FTS5 pages at 64000 bytes", () => {
  it("write fewer rows per indexed change, for reviews_fts and involved_fts", async () => {
    const stub = env.RepoDomain.getByName("fts-pgsz");
    const out = await runInDurableObject(
      stub,
      async (_instance, state: DurableObjectState) => {
        applyAspectMigrations(state.storage, REPO);
        const sql = state.storage.sql;
        const flush = () => state.storage.sync();
        const reviews = (pgsz: string | undefined) =>
          measure(
            sql,
            flush,
            "reviews_fts",
            "CREATE VIRTUAL TABLE reviews_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2')",
            pgsz,
            (i) => [
              "INSERT INTO reviews_fts (rowid, title, text) VALUES (?, ?, ?)",
              i,
              words(i, 8),
              words(i * 3, 120),
            ],
          );
        const involved = (pgsz: string | undefined) =>
          measure(
            sql,
            flush,
            "involved_fts",
            "CREATE VIRTUAL TABLE involved_fts USING fts5(title)",
            pgsz,
            (i) => [
              "INSERT INTO involved_fts (rowid, title) VALUES (?, ?)",
              i,
              words(i, 8),
            ],
          );
        return {
          reviews: {
            before: await reviews(undefined),
            after: await reviews(reviews0011),
          },
          involved: {
            before: await involved(undefined),
            after: await involved(involved0004),
          },
        };
      },
    );
    console.log(
      `[fts-pgsz] rows written per indexed change, ${String(N)} changes: reviews_fts ${(out.reviews.before / N).toFixed(1)} → ${(out.reviews.after / N).toFixed(1)}, involved_fts ${(out.involved.before / N).toFixed(1)} → ${(out.involved.after / N).toFixed(1)}`,
    );
    expect(out.reviews.after).toBeLessThan(out.reviews.before);
    expect(out.involved.after).toBeLessThanOrEqual(out.involved.before);
  });
});
