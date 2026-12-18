// Every aspect a Repo has had stays in its MIGRATIONS: one that's gone keeps its list in
// retired-migrations.ts, ending in a drop. An object that applied an aspect's migrations records
// them for good, every export of it names them, and a restore refuses a migration it doesn't know as
// a newer githost's: githost.ai's backup of 2026-12-17 brought back 6 of 84 repositories when the
// answers aspect went without keeping its list.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyAspectMigrations, type Migration } from "@githost/lib/migrate";
import { describe, expect, it } from "vitest";
import { MIGRATIONS as INBOX_MIGRATIONS } from "../src/inbox/inbox-domain.ts";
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
  "events",
  "export",
  "fork-pull-heads",
  "forks",
  "imports",
  "issue-counts",
  "issues",
  "issues-decisions",
  "merge",
  "merge-decisions",
  "merge-queue",
  "mirror",
  "objects",
  "overlap",
  "owners-asked",
  "packs",
  "project-items",
  "protection",
  "pulls",
  "pulls-decisions",
  "pushhooks",
  "record",
  "refs",
  "releases",
  "replication",
  "repo",
  "repo-retention",
  "reporter-login",
  "said",
  "search",
  "stored",
  "watches",
  "webhooks",
  "wiki",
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

/** The list as it was before these entries, which are the first to leave out of their aspects. */
const before = (
  list: readonly Migration[],
  entries: readonly string[],
): Migration[] =>
  list.filter((m) => {
    const first = list.find(
      (x) => x.aspect === m.aspect && entries.includes(x.aspect + "/" + x.name),
    );
    return first === undefined || m.version < first.version;
  });

describe("a Repo and an Inbox that held decisions", () => {
  const ENTRIES = [
    "decisions/dropped",
    "issues-decisions/dropped",
    "merge-decisions/dropped",
    "pulls-decisions/dropped",
  ];

  it("start with the decisions gone, an auto-merge that waited on one off, and the reviews, auto-merges, events and queue beside them as they were", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("held decisions"),
      (_, state) => {
        const { sql } = state.storage;
        for (const { name } of sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT GLOB '*_fts_*'",
          )
          .toArray())
          sql.exec(`DROP TABLE IF EXISTS "${name}"`);
        const old = before(MIGRATIONS, ENTRIES);
        for (const e of ENTRIES)
          expect(
            MIGRATIONS.some((m) => m.aspect + "/" + m.name === e),
            e,
          ).toBe(true);
        applyAspectMigrations(state.storage, old);
        sql.exec(
          "INSERT INTO decisions (kind, subject, asked_by_id, asked_of_id, holder_id, created_at, updated_at) VALUES ('review', 1, 11, 12, 13, 1, 1)",
        );
        sql.exec(
          "INSERT INTO decision_hops (decision, seq, from_id, to_id, at) VALUES (1, 1, 12, 13, 1)",
        );
        sql.exec(
          "INSERT INTO reviews (review_id, number, author_id, author_relation, act, state, body, revision, commit_oid, submitted_at, updated_at, delegated_by) VALUES (5, 1, 13, 'MEMBER', 7, 'APPROVED', 'good', 1, ?, 1, 1, '[12]')",
          "a".repeat(40),
        );
        // One turned on directly, and one by approving a decision, which merged only while that held.
        for (const [n, decision] of [
          [1, null],
          [2, 1],
        ] as const)
          sql.exec(
            "INSERT INTO auto_merge (number, method, enabled_by_id, act, enabled_at, decision) VALUES (?, 'squash', 11, 7, 1, ?)",
            n,
            decision,
          );
        for (const event of ["decision", "closed"])
          sql.exec(
            "INSERT INTO issue_events (number, event, at, data) VALUES (1, ?, 1, '{}')",
            event,
          );
        const rows = (table: string) =>
          sql.exec(`SELECT * FROM "${table}"`).toArray();
        const queued = rows("actor_queue");
        const [review] = rows("reviews");
        const [auto] = rows("auto_merge");

        applyAspectMigrations(state.storage, MIGRATIONS);

        expect(
          sql
            .exec("SELECT name FROM sqlite_master WHERE name LIKE 'decision%'")
            .toArray(),
        ).toEqual([]);
        const { delegated_by: _d, ...keptReview } = review!;
        expect(rows("reviews")).toEqual([keptReview]);
        const { decision: _a, ...keptAuto } = auto!;
        expect(rows("auto_merge")).toEqual([keptAuto]);
        expect(rows("issue_events").map((e) => e["event"])).toEqual(["closed"]);
        expect(rows("actor_queue")).toEqual(queued);
        expect(applyAspectMigrations(state.storage, MIGRATIONS)).toEqual([]);
      },
    );
  });

  it("the Inbox drops its list of them", async () => {
    await runInDurableObject(
      env.InboxDomain.getByName("held decisions"),
      (_, state) => {
        const { sql } = state.storage;
        applyAspectMigrations(state.storage, INBOX_MIGRATIONS);
        sql.exec("DELETE FROM _migrations WHERE aspect = 'decisions'");
        applyAspectMigrations(
          state.storage,
          before(INBOX_MIGRATIONS, ["decisions/dropped"]),
        );
        sql.exec(
          "INSERT INTO decisions (repo_id, path, v, open, asked_at, card) VALUES (1, 'decision/1', 1, 1, 1, '{}')",
        );
        const ran = applyAspectMigrations(state.storage, INBOX_MIGRATIONS);
        expect(ran.map((x) => x.aspect + "/" + x.name)).toEqual([
          "decisions/dropped",
        ]);
        expect(
          sql
            .exec("SELECT name FROM sqlite_master WHERE name LIKE 'decision%'")
            .toArray(),
        ).toEqual([]);
      },
    );
  });
});
