// Every aspect a Repo has had stays in its MIGRATIONS: one that's gone keeps its list in
// retired-migrations.ts, ending in a drop. An object that applied an aspect's migrations records
// them for good, every export of it names them, and a restore refuses a migration it doesn't know as
// a newer githost's: githost.ai's backup of 2026-12-17 brought back 6 of 84 repositories when the
// answers aspect went without keeping its list.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyAspectMigrations } from "@githost/lib/migrate";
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
  "approvers",
  "audit",
  "cancel-why",
  "ci",
  "costs",
  "decisions",
  "default-checks",
  "deployments",
  "events",
  "export",
  "fork-pull-heads",
  "forks",
  "imports",
  "issue-counts",
  "issue-via",
  "issue-dependencies",
  "issue-links",
  "issues",
  "job-cause",
  "merge",
  "merge-queue",
  "mirror",
  "objects",
  "overlap",
  "overlaps",
  "owners-asked",
  "packs",
  "project-items",
  "protection",
  "pulls",
  "pushhooks",
  "record",
  "record-credit",
  "refs",
  "releases",
  "replication",
  "repo",
  "repo-retention",
  "repo-subscriptions",
  "reporter-login",
  "review-via",
  "roots-log",
  "said",
  "said-first",
  "said-names",
  "said-visibility",
  "search",
  "secret-scanning",
  "stored",
  "watches",
  "webhooks",
  "wiki",
  "wiki-index",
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

  // Every live Repo runs these on its next start, over what it holds.
  it.each([
    // What githost.ai's older repositories record: the aspect's first entry, its tables long dropped.
    ["that recorded answers/1 and lost its tables to record/15", ["answers/2"]],
    // Made after the aspect's code went, so it recorded neither.
    ["that never had the aspect", ["answers/1", "answers/2"]],
  ] as const)(
    "a Repo %s starts with every row as it was",
    async (what, missing) => {
      await runInDurableObject(
        env.RepoDomain.getByName("retired " + what),
        (_, state) => {
          const { sql } = state.storage;
          applyAspectMigrations(state.storage, MIGRATIONS);
          for (const key of missing)
            sql.exec(
              "DELETE FROM _migrations WHERE aspect || '/' || version = ?",
              key,
            );
          sql.exec(
            "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
            "a".repeat(40),
          );
          sql.exec(
            "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
          );
          sql.exec(
            "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 'kept', 11, 'OWNER', 'open', 1, 1)",
          );
          sql.exec("INSERT INTO record_meta (k, v) VALUES ('kept', 'kept')");
          const held = (): Record<string, unknown> => ({
            schema: sql
              .exec(
                "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, name",
              )
              .toArray(),
            ...Object.fromEntries(
              sql
                .exec<{ name: string }>(
                  "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '_migrations' ORDER BY name",
                )
                .toArray()
                .map(({ name }) => [
                  name,
                  sql.exec(`SELECT * FROM "${name}"`).toArray(),
                ]),
            ),
          });
          const before = held();
          const ran = applyAspectMigrations(state.storage, MIGRATIONS);
          expect(ran.map((x) => `${x.aspect}/${String(x.version)}`)).toEqual(
            missing,
          );
          expect(held()).toEqual(before);
          expect(before).toMatchObject({
            refs: [{ name: "refs/heads/main" }],
            issues: [{ title: "kept" }],
          });
          expect(applyAspectMigrations(state.storage, MIGRATIONS)).toEqual([]);
        },
      );
    },
  );
});
