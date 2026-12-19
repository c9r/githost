// A read path takes only reads (githost/githost#305): `read` refuses SQL that isn't one SELECT, the
// types refuse anything else on `query`, `batch` and `primary`, and below them a read batch that
// writes fails (the tests' SQLite under query_only, and D1's rows_written in production).
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  batch,
  notARead,
  primary,
  query,
  read,
  readOnly,
  reads,
  type D1Like,
  type D1StatementLike,
  type Query,
  type Read,
} from "../src/d1.ts";
import { refuse, write } from "../src/write.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

function fresh(): SqliteD1 {
  const d1 = new SqliteD1();
  assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
  return d1;
}

void describe("read", () => {
  void it("takes one SELECT, past comments and a WITH's tables", () => {
    for (const sql of [
      "SELECT 1",
      "  select id FROM accounts WHERE login_lc = ?;",
      "-- a note\nSELECT 1",
      "/* DELETE FROM accounts */ SELECT 1",
      "SELECT ';DELETE FROM accounts' AS s",
      'SELECT "a;b" FROM accounts',
      "WITH asked (lc) AS (SELECT lower(value) FROM json_each(?)) SELECT lc FROM asked",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3), m AS NOT MATERIALIZED (SELECT 2) SELECT * FROM n, m",
    ])
      assert.equal(notARead(sql), undefined, sql);
  });

  void it("refuses a write, however it's dressed", () => {
    for (const [sql, why] of [
      [
        "INSERT INTO refusals (reason) VALUES ('x')",
        "it starts INSERT, not SELECT",
      ],
      [
        "WITH gone AS (SELECT 1) DELETE FROM accounts",
        "it starts DELETE, not SELECT",
      ],
      [
        "WITH RECURSIVE n(i) AS (SELECT 1) UPDATE accounts SET login = 'x'",
        "it starts UPDATE, not SELECT",
      ],
      ["/* SELECT */ DELETE FROM accounts", "it starts DELETE, not SELECT"],
      ["SELECT 1; DELETE FROM accounts", "more than one statement"],
      [
        "SELECT 1 /* ; */; -- x\n INSERT INTO x VALUES (1)",
        "more than one statement",
      ],
      [
        "REPLACE INTO accounts (id) VALUES (1)",
        "it starts REPLACE, not SELECT",
      ],
      ["", "it starts with no keyword, not SELECT"],
    ] as const) {
      assert.equal(notARead(sql), why, sql);
      assert.throws(() => read(sql), /not a read/, sql);
    }
  });
});

void describe("a read path", () => {
  void it("doesn't compile with a write: primary, batch and query take only Read", () => {
    const d1 = fresh();
    const r = reads(d1);
    const insert: Query<{ reason: string }[]> = {
      sql: "INSERT INTO refusals (reason) VALUES ('x') RETURNING reason",
      params: [],
    };
    // Never awaited: each is here for the compiler, which must refuse it.
    const refused = (): unknown[] => [
      // @ts-expect-error: an INSERT isn't a Read.
      primary(r, [insert] as const),
      // @ts-expect-error: refuse() writes, so it's a Write.
      batch(r, [refuse("stale", "1 = 1")] as const),
      // @ts-expect-error: a plain object isn't a Read either.
      query(r, { sql: "SELECT 1", params: [] }),
    ];
    assert.equal(typeof refused, "function");
  });

  void it("fails below the types: the tests' SQLite refuses a write in a read batch", async () => {
    const d1 = fresh();
    // As if a cast had got past the check (allowed only here, in the package's own test).
    const slipped = {
      sql: "INSERT INTO refusals (reason) VALUES ('x')",
      params: [],
    } as unknown as Read<unknown[]>;
    await assert.rejects(
      primary(reads(d1), [slipped] as const),
      /readonly|read only/i,
    );
    await assert.rejects(
      batch(reads(d1), [slipped] as const),
      /readonly|read only/i,
    );
    // Nothing was written, and the connection reads and writes as before.
    const [rows] = await primary(reads(d1), [
      read<{ n: number }[]>("SELECT count(*) AS n FROM refusals"),
    ] as const);
    assert.equal(rows[0]?.n, 0);
    await write({ reads: reads(d1), expected: DIRECTORY_MIGRATIONS.length }, [
      read("SELECT 1"),
    ] as const);
  });

  void it("is seen in production too: a read batch that reports rows written is logged, and throws once that's on", async () => {
    const statement: D1StatementLike = {
      bind: () => statement,
      all: <T>() => Promise.resolve({ results: [] as T[] }),
    };
    const db: D1Like = {
      withSession: () => ({
        prepare: () => statement,
        batch: (statements) =>
          Promise.resolve(
            statements.map(() => ({ results: [], meta: { rows_written: 2 } })),
          ),
        getBookmark: () => null,
      }),
    };
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    const one = [read<unknown[]>("SELECT 1")] as const;
    try {
      // Logged and answered while D1's count for ephemeral b-trees is unknown (THROW_ON_READ_WRITES).
      assert.deepEqual(await primary(reads(db), one), [[]]);
      assert.deepEqual(await batch(reads(db), one), [[]]);
      // Thrown once that's on.
      assert.throws(
        () => readOnly([{ results: [], meta: { rows_written: 2 } }], one, true),
        /a read wrote rows: SELECT 1/,
      );
    } finally {
      console.error = log;
    }
    assert.deepEqual(errors, [
      "directory: a read wrote rows (2): SELECT 1",
      "directory: a read wrote rows (2): SELECT 1",
      "directory: a read wrote rows (2): SELECT 1",
    ]);
  });
});
