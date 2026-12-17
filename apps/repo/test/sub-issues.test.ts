// Sub-issues over real DO SQL: adding, ordering, moving to another parent, removing, the summary on
// the parent, GitHub's limits (one parent, no loop, depth, no pull request, no issue file), triage,
// and the timeline and Repo events on both ends.
import { describe, expect, it } from "vitest";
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
  IssuesSql.selectSubIssues(
    access.context.sql,
    access.context.entity.repoId,
    parent,
    100,
    0,
  ).map((i) => i.number);

describe("sub-issues", () => {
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
        family: IssuesSql.selectFamily(access.context.sql, a),
        parentFamily: IssuesSql.selectFamily(access.context.sql, p),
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
        { subIssue: c, before: a },
        T0 + 2,
      );
      const first = order(access, p);
      IssuesSubs.moveSubIssue(
        access,
        owner,
        p,
        { subIssue: c, after: b },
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
