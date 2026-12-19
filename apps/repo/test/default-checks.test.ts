// Whether the default branch passes (default-checks-ops.ts): which commit decides, what stands while a
// newer one is checked, who's on a failure, and that the Tenant is told only of a change.
import { describe, expect, it } from "vitest";
import * as CiOps from "../src/ci/ci-ops.ts";
import type * as Ci from "../src/ci/ci.ts";
import * as DefaultChecksOps from "../src/default-checks/default-checks-ops.ts";
import type * as DefaultChecks from "../src/default-checks/default-checks.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { actOf } from "./fixtures/acts.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);
const D = "d4".repeat(20);
const owner = acting(OWNER, "admin");

function push(
  access: Repo.ContextAccess,
  old: string,
  next: string,
  now: number,
  name = "refs/heads/main",
): void {
  const [r] = access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next }],
      { act: actOf(OWNER, null, {}), reason: "push", session: null },
      now,
      true,
    ),
  );
  if (r?.ok !== true) throw new Error("refused: " + JSON.stringify(r));
}

const status = (
  access: Repo.ContextAccess,
  oid: string,
  state: Ci.StatusState,
  now: number,
  context = "ci/test",
): void => {
  CiOps.createStatus(
    access,
    acting(AGENT, "write", OWNER),
    oid,
    { state, context },
    now,
  );
};

const check = (
  access: Repo.ContextAccess,
  oid: string,
  name: string,
  conclusion: Ci.Conclusion,
  now: number,
): void => {
  CiOps.createCheck(
    access,
    acting(AGENT, "write", OWNER),
    { headOid: oid, name, status: "completed", conclusion },
    now,
  );
};

/** Every value the Tenant is yet to be sent, in order. */
const sent = (access: Repo.ContextAccess): DefaultChecks.Val[] =>
  ReplicationOps.pending(access.context)
    .map(
      (r) => JSON.parse(r.event) as { type: string; checks: DefaultChecks.Val },
    )
    .filter((e) => e.type === "repo/checks")
    .map((e) => e.checks);

const last = (access: Repo.ContextAccess): DefaultChecks.Val => {
  const v = sent(access).at(-1);
  if (v === undefined) throw new Error("nothing was sent");
  return v;
};

const open = (
  access: Repo.ContextAccess,
  title: string,
  body: string,
  now: number,
): number =>
  IssuesOps.openIssue(
    access,
    owner,
    { create: { title, body }, mentions: [] },
    now,
  ).number;

const edit = (
  access: Repo.ContextAccess,
  number: number,
  patch: { title?: string; state?: "open" | "closed" },
  now: number,
): void => {
  IssuesOps.editIssue(access, owner, { number, patch, mentions: [] }, now);
};

describe("whether the default branch passes", () => {
  it("is none until a commit's checks finish, then that commit's answer, sent only when it changes", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      push(access, ZERO_OID, B, T0, "refs/heads/topic");
      status(access, B, "failure", T0 + 1);
      status(access, A, "pending", T0 + 2);
      status(access, A, "success", T0 + 3);
      status(access, A, "success", T0 + 4, "ci/more");
      return sent(access);
    });
    expect(out).toEqual([
      {
        state: "none",
        since: null,
        commit: null,
        check: null,
        newer: null,
        on: null,
      },
      {
        state: "none",
        since: null,
        commit: null,
        check: null,
        newer: "checking",
        on: null,
      },
      {
        state: "passing",
        since: T0 + 3,
        commit: A,
        check: null,
        newer: null,
        on: null,
      },
    ]);
  });

  it("keeps the last answer while a newer commit is checked, and an older one finishing late still decides", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "success", T0 + 1);
      push(access, A, B, T0 + 2);
      const unchecked = last(access);
      status(access, B, "pending", T0 + 3);
      push(access, B, C, T0 + 4);
      status(access, C, "pending", T0 + 5);
      const checking = last(access);
      status(access, B, "failure", T0 + 6);
      const late = last(access);
      // A commit older than the one that decided says nothing any more.
      const before = sent(access).length;
      status(access, A, "failure", T0 + 7);
      const quiet = sent(access).length === before;
      status(access, C, "success", T0 + 8);
      return { unchecked, checking, late, quiet, now: last(access) };
    });
    expect(out.unchecked).toMatchObject({
      state: "passing",
      commit: A,
      newer: "unchecked",
    });
    expect(out.checking).toMatchObject({
      state: "passing",
      commit: A,
      newer: "checking",
    });
    expect(out.late).toMatchObject({
      state: "failing",
      since: T0 + 6,
      commit: B,
      check: { name: "ci/test", url: null, run: null },
      newer: "checking",
    });
    expect(out.quiet).toBe(true);
    expect(out.now).toMatchObject({
      state: "passing",
      since: T0 + 8,
      commit: C,
      newer: null,
    });
  });

  it("doesn't turn on a cancelled check, and turns on one that failed beside it", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "success", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "build", "cancelled", T0 + 3);
      const cancelled = last(access);
      check(access, B, "lint", "failure", T0 + 4);
      return { cancelled, failed: last(access) };
    });
    expect(out.cancelled).toMatchObject({
      state: "passing",
      commit: A,
      newer: "unchecked",
    });
    expect(out.failed).toMatchObject({
      state: "failing",
      commit: B,
      check: { name: "lint" },
    });
  });

  it("doesn't turn on checks that were only skipped or neutral, and turns on one that succeeded beside them", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "overlaps", "neutral", T0 + 1);
      const none = last(access);
      status(access, A, "failure", T0 + 2);
      push(access, A, B, T0 + 3);
      check(access, B, "lint", "skipped", T0 + 4);
      check(access, B, "overlaps", "neutral", T0 + 5);
      const skipped = last(access);
      check(access, B, "unit", "success", T0 + 6);
      return { none, skipped, passed: last(access) };
    });
    expect(out.none).toMatchObject({ state: "none" });
    expect(out.skipped).toMatchObject({ state: "failing", commit: A });
    expect(out.passed).toMatchObject({ state: "passing", commit: B });
  });

  it("says since when it has failed across later failures, and names a check that still fails", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "failure", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "build", "failure", T0 + 3);
      const other = last(access);
      push(access, B, C, T0 + 4);
      check(access, C, "build", "failure", T0 + 5);
      return { other, same: last(access) };
    });
    expect(out.other).toMatchObject({
      since: T0 + 1,
      commit: B,
      check: { name: "build" },
    });
    expect(out.same).toMatchObject({
      since: T0 + 1,
      commit: B,
      check: { name: "build" },
    });
  });

  it("takes the answer another branch already has when that becomes the default", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      open(access, "On main", A, T0 + 2);
      push(access, ZERO_OID, B, T0 + 2, "refs/heads/next");
      status(access, B, "success", T0 + 3);
      push(access, B, C, T0 + 4, "refs/heads/next");
      access.context.entity = {
        ...access.context.entity,
        defaultBranch: "next",
      };
      DefaultChecksOps.tipMoved(access.context, T0 + 9);
      return last(access);
    });
    expect(out).toEqual({
      state: "passing",
      since: T0 + 3,
      commit: B,
      check: null,
      newer: "unchecked",
      on: null,
    });
  });

  it("works out an answer once for a repository from before it was kept, since when its check finished", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "failure", T0 + 5);
      push(access, A, B, T0 + 6);
      sql.exec("DELETE FROM default_checks");
      const before = sent(access).length;
      DefaultChecksOps.begin(access.context, T0 + 1000);
      const first = sent(access).slice(before);
      DefaultChecksOps.begin(access.context, T0 + 2000);
      return { first, again: sent(access).length - before };
    });
    expect(out.first).toEqual([
      {
        state: "failing",
        since: T0 + 5,
        commit: A,
        check: { name: "lint", url: null, run: null },
        newer: "unchecked",
        on: null,
      },
    ]);
    expect(out.again).toBe(1);
  });
});

describe("who's on a failing default branch", () => {
  it("keeps and sends nothing for a wiki, which has no checks and which its owner's Tenant doesn't list", async () => {
    const out = await withCollab((access) => {
      access.context.sql.exec("UPDATE repo SET wiki_of = 1");
      const { context } = access;
      const wiki = {
        ...access,
        context: { ...context, entity: { ...context.entity, wikiOf: 1 } },
      };
      push(wiki, ZERO_OID, A, T0);
      push(wiki, A, B, T0 + 1);
      const kept = context.sql.exec("SELECT * FROM default_checks").toArray();
      return { sent: sent(wiki), kept };
    });
    expect(out).toEqual({ sent: [], kept: [] });
  });

  it("is the newest open issue that names a failed commit; the next when it closes, and as it's titled now", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      open(access, "Early", "before it failed: " + A, T0);
      status(access, A, "failure", T0 + 1);
      open(access, "Unrelated", "nothing about " + B, T0 + 2);
      const none = last(access).on;
      const first = open(
        access,
        "Main is red",
        "since `" + A.slice(0, 7) + "`",
        T0 + 3,
      );
      // A second failure: a fix that names the first still counts.
      push(access, A, B, T0 + 4);
      status(access, B, "failure", T0 + 5);
      const second = open(access, "Fix " + A, "", T0 + 6);
      const newest = last(access).on;
      edit(access, second, { title: "Fix the test" }, T0 + 7);
      const retitled = last(access).on;
      edit(access, second, { state: "closed" }, T0 + 8);
      const next = last(access).on;
      edit(access, first, { state: "closed" }, T0 + 9);
      const nobody = last(access).on;
      edit(access, first, { state: "open" }, T0 + 10);
      const again = last(access).on;
      push(access, B, C, T0 + 11);
      status(access, C, "success", T0 + 12);
      const passed = last(access).on;
      const left = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      // Failing again: who was on the last stretch isn't on this one.
      push(access, C, D, T0 + 13);
      status(access, D, "failure", T0 + 14);
      const anew = last(access);
      return {
        first,
        second,
        none,
        newest,
        retitled,
        next,
        nobody,
        again,
        passed,
        left,
        anew,
      };
    });
    expect(out.none).toBeNull();
    expect(out.newest).toEqual({
      number: out.second,
      title: "Fix " + A,
      isPull: false,
    });
    expect(out.retitled).toMatchObject({ title: "Fix the test" });
    expect(out.next).toMatchObject({ number: out.first });
    expect(out.nobody).toBeNull();
    expect(out.again).toMatchObject({ number: out.first });
    expect(out.passed).toBeNull();
    // Kept, not deleted: turning writes no link.
    expect(out.left).toBe(2);
    expect(out.anew).toMatchObject({ state: "failing", commit: D, on: null });
  });

  it("counts a link to a run of this repository's on a failed commit, and no other run", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      const run = (oid: string): number =>
        access.context.sql
          .exec<{ id: number }>(
            "INSERT INTO ci_runs (workflow_id, run_number, event, head_oid, actor_id, triggering_actor_id, act, status, " +
              "suite_id, created_at, updated_at, started_at) " +
              "VALUES (1, (SELECT COUNT(*) + 1 FROM ci_runs), 'push', ?, 1, 1, 1, 'completed', 1, 0, 0, 0) RETURNING run_id AS id",
            oid,
          )
          .one().id;
      const url = (name: string, id: number): string =>
        "https://githost.test/mona/" + name + "/actions/runs/" + String(id);
      const name = access.context.entity.name;
      const failed = run(A);
      open(access, "Another commit's", url(name, run(B)), T0 + 2);
      open(access, "Another repository's", url("other", failed), T0 + 3);
      const none = last(access).on;
      const n = open(access, "Ours", url(name, failed) + "/job/9", T0 + 4);
      return { none, n, on: last(access).on };
    });
    expect(out.none).toBeNull();
    expect(out.on).toMatchObject({ number: out.n });
  });
});

describe("what it costs", () => {
  /** The rows `fn` reads and writes. */
  function rows(
    access: Repo.ContextAccess,
    fn: (a: Repo.ContextAccess) => void,
  ): { read: number; written: number } {
    const cursors: {
      readonly rowsRead: number;
      readonly rowsWritten: number;
    }[] = [];
    const sql = new Proxy(access.context.sql, {
      get(target, key) {
        if (key !== "exec") return Reflect.get(target, key) as unknown;
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      },
    });
    fn({ ...access, context: { ...access.context, sql } });
    return {
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    };
  }

  it("is a few rows a change however many checks and links there are, and none written when nothing changed", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      for (let i = 0; i < 60; i++)
        status(
          access,
          A,
          "failure",
          T0 + 1,
          "ci/" + String(i).padStart(2, "0"),
        );
      for (let i = 0; i < 60; i++) open(access, "Seen", A, T0 + 2 + i);
      const same = rows(access, (a) => {
        DefaultChecksOps.checksChanged(a.context, A, T0 + 99);
      });
      const links = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      for (let i = 0; i < 60; i++)
        CiOps.createStatus(
          access,
          acting(AGENT, "write", OWNER),
          B,
          { state: "success", context: "ci/" + String(i) },
          T0 + 100,
        );
      const turned = rows(access, (a) => {
        push(a, A, B, T0 + 101);
      });
      const kept = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      return { same, turned, links, kept, now: last(access) };
    });
    expect(out.now).toMatchObject({ state: "passing", commit: B });
    expect(out.links).toBe(50);
    expect(out.kept).toBe(50);
    // The push and the turn together, measured at 62 read and 36 written with 50 links kept.
    expect(out.turned.written).toBeLessThanOrEqual(36);
    expect(out.turned.read).toBeLessThanOrEqual(62);
    expect(out.same.written).toBe(0);
    expect(out.same.read).toBeLessThanOrEqual(12);
  });
});
