// What a statement's plan does without an index (query-plan.ts), from SQLite's own detail lines as
// workerd's Durable Object SQL gives them.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { explainable, planKinds, singleRowTables } from "../src/query-plan.ts";

void describe("planKinds", () => {
  void it("finds nothing where an index does the work", () => {
    deepStrictEqual(planKinds(["SEARCH t USING COVERING INDEX t_a (a=?)"]), []);
    deepStrictEqual(
      planKinds(["SEARCH t USING INTEGER PRIMARY KEY (rowid=?)"]),
      [],
    );
  });

  void it("finds a sort, whole or in part", () => {
    deepStrictEqual(
      planKinds([
        "SEARCH t USING INDEX t_a (a=?)",
        "USE TEMP B-TREE FOR ORDER BY",
      ]),
      ["sort"],
    );
    deepStrictEqual(
      planKinds([
        "SCAN t USING INDEX t_a",
        "USE TEMP B-TREE FOR RIGHT PART OF ORDER BY",
      ]),
      ["sort"],
    );
  });

  void it("finds a grouping and a table read whole", () => {
    deepStrictEqual(planKinds(["SCAN t", "USE TEMP B-TREE FOR GROUP BY"]), [
      "group",
      "scan",
    ]);
    deepStrictEqual(planKinds(["SCAN t", "USE TEMP B-TREE FOR DISTINCT"]), [
      "group",
      "scan",
    ]);
  });

  void it("doesn't count a scan through an index, a virtual table, a constant or what the plan built", () => {
    deepStrictEqual(
      planKinds([
        "SCAN t USING COVERING INDEX t_a",
        "SCAN json_each VIRTUAL TABLE INDEX 1:",
        "SCAN CONSTANT ROW",
        "MATERIALIZE h",
        "SEARCH access USING INDEX access_account (account_id=?)",
        "SCAN h",
      ]),
      [],
    );
  });
});

void describe("explainable", () => {
  void it("takes one statement that reads or writes rows, its last semicolon dropped", () => {
    strictEqual(explainable("  SELECT 1 FROM t;  "), "SELECT 1 FROM t");
    strictEqual(
      explainable("with x as (select 1) select * from x"),
      "with x as (select 1) select * from x",
    );
    strictEqual(
      explainable("UPDATE t SET a = ? WHERE id = ?"),
      "UPDATE t SET a = ? WHERE id = ?",
    );
  });

  void it("refuses a script, a schema change and a pragma", () => {
    strictEqual(explainable("DELETE FROM t; DROP TABLE t"), undefined);
    strictEqual(explainable("CREATE INDEX t_b ON t (b)"), undefined);
    strictEqual(explainable("PRAGMA table_info(t)"), undefined);
  });
});

void describe("singleRowTables", () => {
  void it("names the tables whose key is held to one value, and a scan of one is none", () => {
    const single = singleRowTables([
      {
        name: "fill",
        sql: "CREATE TABLE fill (\n  id INTEGER PRIMARY KEY CHECK (id = 1),\n  after INTEGER\n) STRICT",
      },
      {
        name: "net",
        sql: 'CREATE TABLE net (one INTEGER PRIMARY KEY CHECK ("one" = 1), n INTEGER)',
      },
      {
        name: "repo",
        sql: "CREATE TABLE repo (repo_id INTEGER PRIMARY KEY, name TEXT)",
      },
      {
        name: "kinds",
        sql: "CREATE TABLE kinds (id INTEGER PRIMARY KEY, k TEXT CHECK (k IN ('a')))",
      },
    ]);
    deepStrictEqual([...single].sort(), ["fill", "net"]);
    deepStrictEqual(planKinds(["SCAN fill"], single), []);
    deepStrictEqual(planKinds(["SCAN repo"], single), ["scan"]);
  });
});
