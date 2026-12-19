// A D1 for tests: node:sqlite behind the part of D1's binding the directory uses (D1Like), with
// D1's batch semantics (one transaction: a failing statement rolls the batch back) and its
// migration table, so the directory's queries run as they would on D1.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  D1Like,
  D1ResultLike,
  D1SessionLike,
  D1StatementLike,
} from "../src/d1.ts";

const sqlValue = (v: unknown): SQLInputValue => {
  if (
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint"
  )
    return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new Error("unsupported parameter: " + typeof v);
};

class Statement implements D1StatementLike {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly values: readonly unknown[];
  constructor(db: DatabaseSync, sql: string, values: readonly unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values: unknown[]): D1StatementLike {
    return new Statement(this.db, this.sql, values);
  }
  run(): unknown[] {
    return this.db.prepare(this.sql).all(...this.values.map(sqlValue));
  }
  all<T>(): Promise<{ results: T[] }> {
    return Promise.resolve({ results: this.run() as T[] });
  }
}

/** A D1 on SQLite. `bookmarks` counts batches, so sessions see their writes. */
export class SqliteD1 implements D1Like {
  readonly db = new DatabaseSync(":memory:");
  private seq = 0;
  constructor() {
    this.db.exec("PRAGMA foreign_keys = on");
  }
  withSession(): D1SessionLike {
    return {
      prepare: (sql: string) => new Statement(this.db, sql),
      batch: (
        statements: D1StatementLike[],
        options?: { readonly readOnly?: boolean },
      ) => this.batch(statements, options?.readOnly === true),
      getBookmark: () => String(this.seq).padStart(8, "0"),
    };
  }
  /** Rows written since the connection opened, as SQLite counts them. */
  private written(): number {
    const row = this.db.prepare("SELECT total_changes() AS n").get() as {
      n: number;
    };
    return row.n;
  }
  /**
   * One batch as D1 runs it, with the rows each statement wrote (`meta.rows_written`). A read-only
   * batch runs under `PRAGMA query_only`, so a write in it fails as it would have to on D1.
   */
  private batch(
    statements: D1StatementLike[],
    readOnly = false,
  ): Promise<D1ResultLike[]> {
    this.db.exec("SAVEPOINT batch");
    if (readOnly) this.db.exec("PRAGMA query_only = 1");
    try {
      const out = statements.map((s) => {
        if (!(s instanceof Statement)) throw new Error("not a test statement");
        const before = this.written();
        const results = s.run();
        return { results, meta: { rows_written: this.written() - before } };
      });
      if (readOnly) this.db.exec("PRAGMA query_only = 0");
      this.db.exec("RELEASE batch");
      this.seq++;
      return Promise.resolve(out);
    } catch (e) {
      if (readOnly) this.db.exec("PRAGMA query_only = 0");
      this.db.exec("ROLLBACK TO batch");
      this.db.exec("RELEASE batch");
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  /** Apply a migrations folder as wrangler does, recording each file in d1_migrations. */
  migrate(dir: string): number {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    );
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const f of files) {
      this.db.exec(readFileSync(join(dir, f), "utf8"));
      this.db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
    }
    return files.length;
  }
}
