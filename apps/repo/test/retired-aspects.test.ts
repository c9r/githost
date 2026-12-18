// Every aspect a Repo has had stays in its MIGRATIONS: one that's gone keeps its list in
// retired-migrations.ts, ending in a drop. An object that applied an aspect's migrations records
// them for good, every export of it names them, and a restore refuses a migration it doesn't know as
// a newer githost's: githost.ai's backup of 2026-12-17 brought back 6 of 84 repositories when the
// answers aspect went without keeping its list.
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";
import { REPO_RETIRED } from "../src/retired-migrations.ts";

/**
 * Every aspect a Repo has ever had. A new aspect adds its name here. Never take a name out: some
 * object, and some backup, still records it.
 */
const EVER = [
  "actor",
  "acts",
  "answers",
  "audit",
  "ci",
  "costs",
  "decisions",
  "events",
  "export",
  "forks",
  "imports",
  "issues",
  "merge",
  "merge-queue",
  "mirror",
  "objects",
  "overlap",
  "packs",
  "project-items",
  "protection",
  "pulls",
  "pushhooks",
  "record",
  "refs",
  "releases",
  "replication",
  "repo",
  "repo-retention",
  "said",
  "search",
  "stored",
  "watches",
  "webhooks",
];

const creates = (sql: string): string[] =>
  [
    ...sql
      .replace(/--[^\n]*/g, "")
      .matchAll(
        /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi,
      ),
  ].map((m) => m[1]!);

describe("retired aspects", () => {
  it("every aspect a Repo has had is still in its MIGRATIONS", () => {
    const current = new Set(MIGRATIONS.map((x) => x.aspect));
    expect(
      [...current].filter((a) => !EVER.includes(a)),
      "a new aspect: add it to EVER",
    ).toEqual([]);
    expect(
      EVER.filter((a) => !current.has(a)),
      "an aspect gone from MIGRATIONS: keep its list in retired-migrations.ts (REPO_RETIRED), ending in an entry that drops its tables",
    ).toEqual([]);
  });

  it("a retired aspect's last migration drops every table its list makes", () => {
    for (const a of new Set(REPO_RETIRED.map((x) => x.aspect))) {
      const list = REPO_RETIRED.filter((x) => x.aspect === a);
      const last = list.at(-1)!;
      const text = "sql" in last ? last.sql : "";
      for (const x of list)
        for (const t of "sql" in x ? creates(x.sql) : [])
          expect(text, `${a}/${String(last.version)} drops ${t}`).toMatch(
            new RegExp(
              `DROP\\s+TABLE\\s+(IF\\s+EXISTS\\s+)?["\`]?${t}\\b`,
              "i",
            ),
          );
    }
  });
});
