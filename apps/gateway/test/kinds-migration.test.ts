// users-and-agents: a person's kind is "user", no longer "human", in stored rows too (each DO's
// "kinds" migration, migrations/kinds/). Running a migration again on a started DO proves it names
// only tables and columns that exist there (SQLite resolves them even when no row matches); rows
// stored with "human", as columns and as JSON, read "user" after it.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import kindsAccount from "../migrations/kinds/0001-account.sql";
import kindsInbox from "../migrations/kinds/0001-inbox.sql";
import kindsRepo from "../migrations/kinds/0001-repo.sql";
import kindsTenant from "../migrations/kinds/0001-tenant.sql";
import { accountStubByLogin, repoStub, tenantStub } from "../src/env";
import { inboxStub } from "../src/events/notify";

const applied = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM _migrations WHERE aspect = 'kinds'",
    )
    .one().n;

const OLD_ACTOR = JSON.stringify({ login: "ann", type: "User", kind: "human" });
const OLD_PAYLOAD = JSON.stringify({
  requested_reviewer: "bob",
  requested_reviewer_kind: "human",
  title: 'says "kind":"human" in text',
});

describe("the kinds migration", () => {
  it("moves the Repo DO's columns and JSON from human to user", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "kinds/one")),
      (_r, s) => {
        const sql = s.storage.sql;
        expect(applied(sql)).toBe(1);
        sql.exec(
          "INSERT INTO issues (number, title, body, author, author_kind, created_at, updated_at) VALUES (1, 't', '', 'ann', 'human', 1, 1)",
        );
        sql.exec(
          "INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, auto_merge) VALUES (2, 't', 'refs/heads/main', 'ann', 'human', 'open', 'x', 1, 0, 0, ?)",
          JSON.stringify({ by: "ann", byKind: "human", method: "merge" }),
        );
        sql.exec(
          "INSERT INTO repo_events (type, action, actor, at, payload) VALUES ('pull_request', 'review_requested', ?, 1, ?)",
          OLD_ACTOR,
          OLD_PAYLOAD,
        );
        sql.exec(kindsRepo);
        expect(
          sql.exec<{ k: string }>("SELECT author_kind AS k FROM issues").one()
            .k,
        ).toBe("user");
        const rv = sql
          .exec<{
            k: string;
            a: string;
          }>("SELECT author_kind AS k, auto_merge AS a FROM reviews")
          .one();
        expect(rv.k).toBe("user");
        expect(JSON.parse(rv.a)).toMatchObject({ byKind: "user" });
        const ev = sql
          .exec<{
            actor: string;
            payload: string;
          }>("SELECT actor, payload FROM repo_events")
          .one();
        expect(JSON.parse(ev.actor)).toMatchObject({ kind: "user" });
        // A key's value changes; text that merely mentions it, escaped inside a string, doesn't.
        expect(JSON.parse(ev.payload)).toEqual({
          requested_reviewer: "bob",
          requested_reviewer_kind: "user",
          title: 'says "kind":"human" in text',
        });
      },
    );
  });

  it("moves the Account, Tenant and Inbox DOs' rows too", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "kinds-acct")),
      (_a, s) => {
        const sql = s.storage.sql;
        expect(applied(sql)).toBe(1);
        sql.exec(
          "INSERT INTO repo_events (type, action, actor, at, payload) VALUES ('member', 'added', ?, 1, '{}')",
          OLD_ACTOR,
        );
        sql.exec(kindsAccount);
        const actor = sql
          .exec<{ a: string }>("SELECT actor AS a FROM repo_events")
          .one().a;
        expect(JSON.parse(actor)).toMatchObject({ kind: "user" });
      },
    );
    await runInDurableObject(tenantStub(env, 9_901), (_t, s) => {
      const sql = s.storage.sql;
      expect(applied(sql)).toBe(1);
      sql.exec(
        "INSERT INTO feed (tenant, rid, repo, repo_seq, type, agent, kind, at, data) VALUES (9901, 1, 'o/r', 1, 'push', 'ann', 'human', 1, ?)",
        OLD_PAYLOAD,
      );
      sql.exec(kindsTenant);
      const f = sql
        .exec<{ k: string; d: string }>("SELECT kind AS k, data AS d FROM feed")
        .one();
      expect(f.k).toBe("user");
      expect(JSON.parse(f.d)).toMatchObject({
        requested_reviewer_kind: "user",
      });
    });
    await runInDurableObject(inboxStub(env, "kinds-inbox"), (_i, s) => {
      const sql = s.storage.sql;
      expect(applied(sql)).toBe(1);
      sql.exec(kindsInbox);
    });
  });
});
