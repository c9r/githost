import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DIRECTORY_MIGRATIONS, FACTS_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const dir = (db: string): string =>
  join(import.meta.dirname, "..", "migrations", db);
const files = (db: string): string[] =>
  readdirSync(dir(db))
    .filter((f) => f.endsWith(".sql"))
    .sort();

void describe("the migrations", () => {
  void it("lists every file the guard counts, in order", () => {
    assert.deepEqual([...DIRECTORY_MIGRATIONS], files("directory"));
    assert.deepEqual([...FACTS_MIGRATIONS], files("facts"));
  });

  void it("apply on SQLite and mark the directory's storage epoch", () => {
    const d1 = new SqliteD1();
    d1.migrate(dir("directory"));
    const rows = d1.db
      .prepare("SELECT v FROM instance_meta WHERE k = 'storage_epoch'")
      .all();
    assert.deepEqual(
      rows.map((r) => r.v),
      ["ids"],
    );
    new SqliteD1().migrate(dir("facts"));
  });
});
