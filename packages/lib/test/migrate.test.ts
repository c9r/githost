// The migration list's own check (src/migrate.ts checkMigrations): pure, so it runs here. Applying
// a list needs a Durable Object's SQL, which only workerd has; each Worker's suite applies its own.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkMigrations, type Migration } from "../src/migrate.ts";

const entry = (aspect: string, version: number): Migration => ({
  aspect,
  version,
  name: aspect + "-" + String(version),
  sql: "SELECT 1",
});

void describe("checkMigrations", () => {
  void it("takes each aspect's versions from 1 in steps of 1, aspects interleaved", () => {
    assert.doesNotThrow(() => {
      checkMigrations([
        entry("actor", 1),
        entry("repo", 1),
        entry("repo", 2),
        entry("actor", 2),
      ]);
    });
  });

  void it("refuses a gap, a repeat or a start past 1: each would skip or repeat an entry", () => {
    for (const list of [
      [entry("repo", 1), entry("repo", 3)],
      [entry("repo", 1), entry("repo", 1)],
      [entry("repo", 2)],
    ])
      assert.throws(() => {
        checkMigrations(list);
      }, /migrations: repo version/);
  });
});
