// A decision's principal not known by id yet is NULL, never 0 (repo/decisions.ts; decisions
// migration 3, program projects/platform/issues/id-zero-means-none.md). Rows from before say 0: the
// migration makes them NULL, and the login still matches them, so a list by holder finds them.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import decisions0003 from "../migrations/decisions/0003-null-ids.sql";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { canDecide, type DecisionFacts } from "../src/auth/can";
import { listDecisions } from "../src/repo/decisions";

describe("decisions without ids", () => {
  it("migration 3 turns 0 into NULL, and a holder known only by login is still found", async () => {
    const stub = await constructed(
      repoStub(env, `decisions-null-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      // The table as version 2 had it: ids NOT NULL, 0 for "not known yet".
      sql.exec("DROP TABLE decisions");
      sql.exec("DROP TABLE decision_hops");
      sql.exec(`CREATE TABLE decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, subject INTEGER NOT NULL, ref TEXT,
        title TEXT NOT NULL DEFAULT '', question TEXT, state TEXT NOT NULL DEFAULT 'open',
        asked_by_id INTEGER NOT NULL, asked_by_login TEXT NOT NULL, asked_by_type TEXT NOT NULL DEFAULT 'User',
        asked_of_id INTEGER NOT NULL, asked_of_login TEXT NOT NULL, asked_of_type TEXT NOT NULL DEFAULT 'User',
        holder_id INTEGER NOT NULL, holder_login TEXT NOT NULL, holder_type TEXT NOT NULL DEFAULT 'User',
        author_login TEXT, author_id INTEGER, author_owner TEXT, author_kind TEXT,
        decided_by_id INTEGER, decided_by_login TEXT, decided_at INTEGER, note TEXT, counts INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        head TEXT, decided_by_type TEXT, decided_by_owner TEXT, decided_by_owner_id INTEGER)`);
      sql.exec(`CREATE TABLE decision_hops (
        decision INTEGER NOT NULL, seq INTEGER NOT NULL,
        from_id INTEGER NOT NULL, from_login TEXT NOT NULL, from_type TEXT NOT NULL DEFAULT 'User',
        to_id INTEGER NOT NULL, to_login TEXT NOT NULL, to_type TEXT NOT NULL DEFAULT 'User',
        note TEXT, at INTEGER NOT NULL, PRIMARY KEY (decision, seq))`);
      const row = (holderId: number, holder: string) =>
        sql.exec(
          `INSERT INTO decisions (kind, subject, asked_by_id, asked_by_login, asked_of_id, asked_of_login,
             holder_id, holder_login, created_at, updated_at)
           VALUES ('ask', 1, 7, 'ana', ?, ?, ?, ?, 1, 1)`,
          holderId,
          holder,
          holderId,
          holder,
        );
      row(0, "Pat"); // asked of a login with no id yet
      row(42, "kim");
      sql.exec(
        "INSERT INTO decision_hops VALUES (2, 1, 42, 'kim', 'User', 0, 'Pat', 'User', NULL, 1)",
      );
      sql.exec(decisions0003);
      const ids = sql
        .exec<{ holder_id: number | null; asked_of_id: number | null }>(
          "SELECT holder_id, asked_of_id FROM decisions ORDER BY id",
        )
        .toArray();
      expect(ids).toEqual([
        { holder_id: null, asked_of_id: null },
        { holder_id: 42, asked_of_id: 42 },
      ]);
      expect(
        sql.exec("SELECT to_id FROM decision_hops").one().to_id,
      ).toBeNull();
      const held = (id: number | null, login: string) =>
        listDecisions(sql, {
          state: "open",
          holder: { id, login },
          kind: undefined,
          subject: undefined,
          page: 1,
          perPage: 10,
        }).items.map((d) => [d.holder.id, d.holder.login]);
      // Pat, now with an account (id 9), still holds the one asked of their login.
      expect(held(9, "pat")).toEqual([[null, "Pat"]]);
      expect(held(42, "kim")).toEqual([[42, "kim"]]);
      // A caller with no id holds nothing by its id, and no row matches an empty login.
      expect(held(null, "")).toEqual([]);
    });
  });

  it("a decider without an id holds only a place without an id under its own login", () => {
    const pat = { id: null, login: "Pat" };
    const f: DecisionFacts = {
      kind: "ask",
      ref: null,
      state: "open",
      asked_of: pat,
      holder: pat,
      chain: [],
      author: null,
    };
    const noId = {
      id: null,
      login: "admin",
      type: "User" as const,
      owner: null,
      role: "admin" as const,
      siteAdmin: true,
    };
    expect(canDecide(f, noId, "approve").ok).toBe(false);
    expect(canDecide(f, noId, "take_back").ok).toBe(false);
    // Its own place (a review it answers directly) is its to decide...
    const mine = { ...f, holder: { id: null, login: "admin" } };
    expect(canDecide(mine, noId, "approve").ok).toBe(true);
    // ...but never an account's, even one that shared the login.
    expect(
      canDecide({ ...f, holder: { id: 5, login: "admin" } }, noId, "approve")
        .ok,
    ).toBe(false);
    // Nor a job's place a different id-less actor holds.
    expect(
      canDecide(
        mine,
        { ...noId, login: "github-actions", type: "Bot" },
        "approve",
      ).ok,
    ).toBe(false);
    expect(
      canDecide(f, { ...noId, type: "Anonymous", role: null }, "feedback"),
    ).toMatchObject({ ok: false, reason: "sign in to decide" });
    // Pat, with an account now, holds it by login.
    expect(
      canDecide(
        { ...f, holder: { id: 9, login: "Pat" } },
        { ...noId, id: 9, login: "Pat", siteAdmin: false },
        "approve",
      ).ok,
    ).toBe(true);
  });
});
