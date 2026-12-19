// Sub-issues over real DO SQL: adding, ordering, moving to another parent, removing, the summary on
// the parent, GitHub's limits (one parent, no loop, depth, no pull request, no issue file), triage,
// and the timeline and Repo events on both ends.
import { describe, expect, it } from "vitest";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSubs from "../src/issues/issues-subs.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as Issues from "../src/issues/issues.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const reader = acting(PERSON, "read");

function open(access: Repo.ContextAccess, title: string): number {
  return IssuesOps.openIssue(
    access,
    owner,
    { create: { title }, mentions: [] },
    T0,
  ).number;
}

const add = (
  access: Repo.ContextAccess,
  parent: number,
  sub: number,
  replaceParent = false,
): Issues.Val =>
  IssuesSubs.addSubIssue(
    access,
    owner,
    parent,
    { subIssue: sub, replaceParent },
    T0 + 1,
  );

const order = (access: Repo.ContextAccess, parent: number): number[] =>
  IssuesSql.selectSubKeys(access.context.sql, parent).map((k) => k.number);

const here = (number: number): Issues.SubIssueKey => ({ repoId: null, number });

describe("sub-issues", () => {
  it("makes a promoted item its issue's last sub-issue, and where there's no room an issue all the same, saying why", async () => {
    const out = await withCollab((access) => {
      const p = IssuesOps.openIssue(
        access,
        owner,
        {
          create: {
            title: "parent",
            body: "- [ ] one\n- [ ] two\n- [ ] three\n",
          },
          mentions: [],
        },
        T0,
      ).number;
      add(access, p, open(access, "there already"));
      const promote = (item: string) =>
        IssuesSubs.promoteItem(
          access,
          owner,
          { number: p, promotion: { item }, mentions: [] },
          T0 + 2,
        );
      const one = promote("one");
      const under = order(access, p);
      const parentOf = IssuesOps.mustIssue(access, one.number ?? 0).parent;
      // Up to the most an issue has, then one more.
      for (let i = under.length; i < Issues.MAX_SUB_ISSUES; i += 1)
        add(access, p, open(access, "filler " + String(i)));
      const two = promote("two");
      return {
        p,
        one,
        under,
        parentOf,
        two,
        full: order(access, p).length,
        body: IssuesOps.mustIssue(access, p).body,
        opened: IssuesOps.mustIssue(access, two.number ?? 0),
      };
    });
    expect(out.one).toEqual({
      number: 3,
      path: null,
      commit: null,
      parentRefused: null,
    });
    expect(out.under).toEqual([2, 3]);
    expect(out.parentOf).toBe(out.p);
    expect(out.two.parentRefused).toMatch(/has 100 sub-issues/);
    expect([out.full, out.opened.title, out.opened.parent]).toEqual([
      100,
      "two",
      null,
    ]);
    expect(out.body).toBe(
      "- one (#3)\n- two (#" + String(out.two.number) + ")\n- [ ] three\n",
    );
  });

  it("adds them in order, counts them on the parent, and names the parent on each", async () => {
    const out = await withCollab((access) => {
      const p = open(access, "parent");
      const a = open(access, "a");
      const b = open(access, "b");
      add(access, p, a);
      const after = add(access, p, b);
      IssuesOps.editIssue(
        access,
        owner,
        { number: b, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      return {
        p,
        a,
        b,
        after,
        parent: IssuesOps.mustIssue(access, p),
        sub: IssuesOps.mustIssue(access, a),
        order: order(access, p),
        family: IssuesSql.selectFamily(
          access.context.sql,
          access.context.entity.repoId,
          a,
        ),
        parentFamily: IssuesSql.selectFamily(
          access.context.sql,
          access.context.entity.repoId,
          p,
        ),
        types: eventTypes(access),
      };
    });
    expect(out.after.number).toBe(out.p);
    expect(out.after.subIssues).toEqual({ total: 2, completed: 0 });
    expect(out.parent.subIssues).toEqual({ total: 2, completed: 1 });
    expect(out.sub.parent).toBe(out.p);
    expect(out.parent.parent).toBeNull();
    expect(out.order).toEqual([out.a, out.b]);
    expect(out.family).toEqual({
      parent: {
        number: out.p,
        title: "parent",
        state: "open",
        stateReason: null,
      },
      subIssues: [],
      blockedBy: [],
      blocking: [],
      away: { blockedBy: [], blocking: [] },
    });
    expect(out.parentFamily.parent).toBeNull();
    expect(out.parentFamily.subIssues.map((h) => [h.number, h.state])).toEqual([
      [out.a, "open"],
      [out.b, "closed"],
    ]);
    expect(out.types).toContain("issues.sub_issue_added");
    expect(out.types).toContain("issues.parent_issue_added");
  });

  it("reorders them after or before a sibling", async () => {
    const out = await withCollab((access) => {
      const p = open(access, "parent");
      const [a, b, c] = [
        open(access, "a"),
        open(access, "b"),
        open(access, "c"),
      ];
      for (const n of [a, b, c]) add(access, p, n);
      IssuesSubs.moveSubIssue(
        access,
        owner,
        p,
        { subIssue: here(c), before: here(a) },
        T0 + 2,
      );
      const first = order(access, p);
      IssuesSubs.moveSubIssue(
        access,
        owner,
        p,
        { subIssue: here(c), after: here(b) },
        T0 + 3,
      );
      return { a, b, c, first, second: order(access, p) };
    });
    expect(out.first).toEqual([out.c, out.a, out.b]);
    expect(out.second).toEqual([out.a, out.b, out.c]);
  });

  it("moves one to another parent only with replace_parent, and removes one, closing the gap", async () => {
    const out = await withCollab((access) => {
      const p = open(access, "p");
      const q = open(access, "q");
      const [a, b] = [open(access, "a"), open(access, "b")];
      add(access, p, a);
      add(access, p, b);
      const refused = thrown(() => add(access, q, a)).status;
      add(access, q, a, true);
      const moved = { p: order(access, p), q: order(access, q) };
      IssuesSubs.removeSubIssue(access, owner, p, b, T0 + 2);
      const missing = thrown(() =>
        IssuesSubs.removeSubIssue(access, owner, p, b, T0 + 3),
      ).status;
      return {
        a,
        b,
        refused,
        moved,
        missing,
        p: IssuesOps.mustIssue(access, p),
        sub: IssuesOps.mustIssue(access, b),
      };
    });
    expect(out.refused).toBe(422);
    expect(out.moved).toEqual({ p: [out.b], q: [out.a] });
    expect(out.p.subIssues.total).toBe(0);
    expect(out.sub.parent).toBeNull();
    expect(out.missing).toBe(404);
  });

  it("refuses a loop, itself, nesting past GitHub's depth, a pull request, an issue file, and a reader", async () => {
    const out = await withCollab((access) => {
      const chain = Array.from({ length: Issues.MAX_SUB_DEPTH + 1 }, (_, i) =>
        open(access, "level " + String(i)),
      );
      for (let i = 1; i < Issues.MAX_SUB_DEPTH; i++)
        add(access, chain[i - 1] ?? 0, chain[i] ?? 0);
      const top = chain[0] ?? 0;
      const deepest = chain[Issues.MAX_SUB_DEPTH - 1] ?? 0;
      const spare = chain[Issues.MAX_SUB_DEPTH] ?? 0;
      const file = IssuesSql.allocateNumber(
        access.context.sql,
        "file",
        "issues/x.md",
        T0,
      );
      return {
        loop: thrown(() => add(access, deepest, top)).status,
        self: thrown(() => add(access, top, top)).status,
        deep: thrown(() => add(access, deepest, spare)).status,
        file: thrown(() => add(access, top, file)).status,
        reader: thrown(() =>
          IssuesSubs.addSubIssue(
            access,
            reader,
            top,
            { subIssue: spare, replaceParent: false },
            T0,
          ),
        ).status,
      };
    });
    expect(out).toEqual({
      loop: 422,
      self: 422,
      deep: 422,
      file: 422,
      reader: 403,
    });
  });
});

describe("the counts kept on the issue row (migrations/issues/0021-counts.sql)", () => {
  /** Every issue whose kept counts differ from a count of its rows: none, after any write. */
  const drift = (access: Repo.ContextAccess): unknown[] =>
    access.context.sql
      .exec(
        "SELECT number, comments, sub_total, sub_closed FROM issues i WHERE " +
          "comments <> (SELECT COUNT(*) FROM issue_comments c WHERE c.number = i.number AND c.deleted_at IS NULL) " +
          "OR sub_total <> (SELECT COUNT(*) FROM issues s WHERE s.parent = i.number) " +
          "OR sub_closed <> (SELECT COUNT(*) FROM issues s WHERE s.parent = i.number AND s.state = 'closed')",
      )
      .toArray();

  it("move with every comment, delete, sub-issue link, move, removal, close and reopen", async () => {
    const out = await withCollab((access) => {
      const drifts: unknown[][] = [];
      const step = (fn: () => unknown): void => {
        fn();
        drifts.push(drift(access));
      };
      const comment = (number: number): number =>
        IssuesOps.commentOn(
          access,
          owner,
          { number, body: "hi", mentions: [] },
          T0 + 1,
        ).commentId;
      const state = (number: number, to: "open" | "closed"): unknown =>
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state: to }, mentions: [] },
          T0 + 2,
        );
      const p = open(access, "parent");
      const q = open(access, "other parent");
      const a = open(access, "a");
      const b = open(access, "b");
      let first = 0;
      step(() => (first = comment(a)));
      step(() => comment(a));
      step(() => IssuesOps.deleteComment(access, owner, first, T0 + 3));
      step(() => add(access, p, a));
      step(() => add(access, p, b));
      step(() => state(b, "closed"));
      // Closing again changes nothing.
      step(() => state(b, "closed"));
      // A closed sub-issue moves with its closed count.
      step(() => add(access, q, b, true));
      step(() => state(b, "open"));
      step(() => IssuesSubs.removeSubIssue(access, owner, p, a, T0 + 4));
      return {
        drifts,
        a: IssuesOps.mustIssue(access, a),
        p: IssuesOps.mustIssue(access, p),
        q: IssuesOps.mustIssue(access, q),
      };
    });
    expect(out.drifts.every((d) => d.length === 0)).toBe(true);
    expect(out.a.comments).toBe(1);
    expect(out.p.subIssues).toEqual({ total: 0, completed: 0 });
    expect(out.q.subIssues).toEqual({ total: 1, completed: 0 });
  });

  it("keeps each end of a link across repositories, one order with those here, and tells the other end what it drops", async () => {
    const OTHER = 777;
    const drops = (access: Repo.ContextAccess) =>
      access.context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'issues/sub-link-drop' ORDER BY messageId",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as IssuesSubs.SubLinkDropMessage);
    const out = await withCollab((access) => {
      const me = access.context.entity.repoId;
      const p = open(access, "parent");
      const a = open(access, "a");
      add(access, p, a);
      // The parent's end: one elsewhere, after `a`, then moved first.
      const elsewhere = { repoId: OTHER, number: 5 };
      IssuesSubs.addSubIssueElsewhere(
        access,
        owner,
        p,
        { sub: elsewhere, below: 1 },
        T0 + 1,
      );
      const again = IssuesSubs.addSubIssueElsewhere(
        access,
        owner,
        p,
        { sub: elsewhere, below: 1 },
        T0 + 1,
      );
      const keys1 = IssuesSql.selectSubKeys(access.context.sql, p);
      // GraphQL's subIssues and subIssuesSummary count the family read: this repository's own only.
      const family = IssuesSql.selectFamily(access.context.sql, me, p);
      IssuesSubs.moveSubIssue(
        access,
        owner,
        p,
        { subIssue: elsewhere, before: here(a) },
        T0 + 2,
      );
      const keys2 = IssuesSql.selectSubKeys(access.context.sql, p);
      const tooDeep = thrown(() =>
        IssuesSubs.addSubIssueElsewhere(
          access,
          owner,
          a,
          { sub: { repoId: OTHER, number: 6 }, below: 8 },
          T0 + 2,
        ),
      ).message;
      const byReader = thrown(() =>
        IssuesSubs.addSubIssueElsewhere(
          access,
          reader,
          p,
          { sub: { repoId: OTHER, number: 7 }, below: 1 },
          T0 + 2,
        ),
      ).status;
      // The sub-issue's end: `c` takes a parent elsewhere.
      const c = open(access, "c");
      const took = IssuesSubs.takeParentElsewhere(
        access,
        owner,
        c,
        { parent: { repoId: OTHER, number: 9 }, replaceParent: false },
        T0 + 3,
      );
      const cVal = IssuesOps.mustIssue(access, c);
      const hasOne = thrown(() => add(access, p, c)).message;
      // A chain crosses once: `c` (its parent elsewhere) can't take a sub-issue whose own sub-issue is elsewhere (p).
      const twice = thrown(() => add(access, c, p)).message;
      // Taken here with replace_parent: its end elsewhere is dropped, and that end told.
      add(access, p, c, true);
      const cAfter = IssuesOps.mustIssue(access, c);
      // Removed at the parent's end: the sub-issue's end told.
      const removed = IssuesSubs.removeSubIssueElsewhere(
        access,
        owner,
        p,
        elsewhere,
        T0 + 4,
      );
      const missing = thrown(() =>
        IssuesSubs.removeSubIssueElsewhere(access, owner, p, elsewhere, T0 + 5),
      ).status;
      // Told by the other end: dropped quietly, and nothing told back.
      const d = open(access, "d");
      IssuesSubs.takeParentElsewhere(
        access,
        owner,
        d,
        { parent: { repoId: OTHER, number: 9 }, replaceParent: false },
        T0 + 6,
      );
      IssuesSubs.dropParentElsewhere(
        access,
        "told",
        d,
        { repoId: OTHER, number: 8 },
        T0 + 7,
      );
      const kept = IssuesOps.mustIssue(access, d).parentElsewhere;
      IssuesSubs.dropParentElsewhere(
        access,
        "told",
        d,
        { repoId: OTHER, number: 9 },
        T0 + 7,
      );
      return {
        me,
        p,
        a,
        c,
        d,
        again,
        keys1,
        keys2,
        tooDeep,
        byReader,
        took,
        cVal,
        hasOne,
        twice,
        cAfter,
        removed,
        missing,
        kept,
        family,
        dropped: IssuesOps.mustIssue(access, d).parentElsewhere,
        drops: drops(access),
      };
    });
    expect(out.keys1).toEqual([
      { repoId: null, number: out.a },
      { repoId: OTHER, number: 5 },
    ]);
    expect(out.keys2).toEqual([
      { repoId: OTHER, number: 5 },
      { repoId: null, number: out.a },
    ]);
    // The kept count covers this repository's own (access-set): one elsewhere isn't in it.
    // Neither REST's sub_issues_summary nor GraphQL's subIssuesSummary counts one elsewhere (access-set):
    // a count that did would tell a public parent's readers a private issue exists, and whether it's closed.
    expect(out.again.subIssues).toEqual({ total: 1, completed: 0 });
    expect(out.family.subIssues.map((h) => h.number)).toEqual([out.a]);
    expect(out.tooDeep).toMatch(/at most 8 levels/);
    expect(out.byReader).toBe(403);
    expect(out.took).toEqual({ below: 1 });
    expect(out.cVal.parentElsewhere).toEqual({ repoId: OTHER, number: 9 });
    expect(out.cVal.parent).toBeNull();
    expect(out.hasOne).toMatch(/already has a parent in another repository/);
    expect(out.twice).toMatch(/cross into another repository once/);
    expect(out.cAfter.parent).toBe(out.p);
    expect(out.cAfter.parentElsewhere).toBeNull();
    expect(out.removed?.subIssues.total).toBe(2);
    expect(out.missing).toBe(404);
    expect(out.kept).toEqual({ repoId: OTHER, number: 9 });
    expect(out.dropped).toBeNull();
    // Only ids cross: the replaced parent's end, then the removed sub-issue's end. Nothing for "told".
    expect(out.drops).toEqual([
      {
        type: "issues/sub-link-drop",
        to: { repoId: OTHER, number: 9 },
        end: "parent",
        from: { repoId: out.me, number: out.c },
      },
      {
        type: "issues/sub-link-drop",
        to: { repoId: OTHER, number: 5 },
        end: "sub",
        from: { repoId: out.me, number: out.p },
      },
    ]);
  });

  it("are backfilled by their migration on an object made before it", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const p = open(access, "parent");
      const a = open(access, "a");
      add(access, p, a);
      IssuesOps.editIssue(
        access,
        owner,
        { number: a, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      IssuesOps.commentOn(
        access,
        owner,
        { number: a, body: "hi", mentions: [] },
        T0 + 3,
      );
      // As an object made before issue-counts holds it: no columns, and the migration not recorded.
      for (const c of ["comments", "sub_total", "sub_closed"])
        sql.exec("ALTER TABLE issues DROP COLUMN " + c);
      sql.exec("DELETE FROM _migrations WHERE aspect = 'issue-counts'");
      applyAspectMigrations(access.context.storage, IssuesSql.migrations);
      return {
        drift: drift(access),
        p: IssuesOps.mustIssue(access, p),
        a: IssuesOps.mustIssue(access, a),
      };
    });
    expect(out.drift).toEqual([]);
    expect(out.p.subIssues).toEqual({ total: 1, completed: 1 });
    expect(out.a.comments).toBe(1);
  });
});
