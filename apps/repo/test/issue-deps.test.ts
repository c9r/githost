// Issue dependencies over real DO SQL: linking and unlinking, the counts on both issues as blockers
// close and reopen, the rules (triage, not itself, a number that's there, the most each way), all
// or none, and the timeline and Repo events on both ends.
import { describe, expect, it } from "vitest";
import * as IssuesDeps from "../src/issues/issues-deps.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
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

function change(
  access: Repo.ContextAccess,
  number: number,
  add: readonly number[],
  remove: readonly number[] = [],
  now = T0 + 1,
): Issues.Val {
  return IssuesDeps.changeBlockedBy(
    access,
    owner,
    number,
    { add, remove },
    now,
  );
}

function setState(
  access: Repo.ContextAccess,
  number: number,
  state: "open" | "closed",
): void {
  IssuesOps.editIssue(
    access,
    owner,
    { number, patch: { state }, mentions: [] },
    T0 + 5,
  );
}

const counts = (
  access: Repo.ContextAccess,
  number: number,
): Issues.DependencyCounts => IssuesOps.mustIssue(access, number).dependencies;

describe("issue dependencies", () => {
  it("links both ends, lists the latest first, and records it on each", async () => {
    const out = await withCollab((access) => {
      const [a, b, c] = [
        open(access, "a"),
        open(access, "b"),
        open(access, "c"),
      ];
      change(access, a, [b], [], T0 + 1);
      const after = change(access, a, [c], [], T0 + 2);
      const { sql, entity } = access.context;
      return {
        a,
        b,
        c,
        after,
        ofA: IssuesSql.selectDependencies(sql, entity.repoId, a),
        ofB: IssuesSql.selectDependencies(sql, entity.repoId, b),
        whole: IssuesSql.selectDependencyIssues(
          sql,
          entity.repoId,
          a,
          "blocked_by",
          1,
          1,
        ).map((i) => i.number),
        types: eventTypes(access),
      };
    });
    expect(out.after.dependencies).toEqual({
      blockedBy: 2,
      blocking: 0,
      totalBlockedBy: 2,
      totalBlocking: 0,
    });
    expect(out.ofA.blockedBy.map((d) => [d.number, d.title])).toEqual([
      [out.c, "c"],
      [out.b, "b"],
    ]);
    expect(out.ofB.blocking.map((d) => d.number)).toEqual([out.a]);
    expect(out.whole).toEqual([out.b]);
    expect(out.types).toContain("issues.blocked_by_added");
    expect(out.types).toContain("issues.blocking_added");
  });

  it("is blocked only while a blocker is open, as blockers close, reopen and come off", async () => {
    const out = await withCollab((access) => {
      const [a, b] = [open(access, "a"), open(access, "b")];
      change(access, a, [b]);
      setState(access, b, "closed");
      const closed = counts(access, a);
      setState(access, b, "open");
      const reopened = counts(access, a);
      setState(access, a, "closed");
      const blocker = counts(access, b);
      setState(access, b, "closed");
      change(access, a, [], [b]);
      return {
        closed,
        reopened,
        blocker,
        after: [counts(access, a), counts(access, b)],
      };
    });
    expect(out.closed).toMatchObject({ blockedBy: 0, totalBlockedBy: 1 });
    expect(out.reopened).toMatchObject({ blockedBy: 1, totalBlockedBy: 1 });
    expect(out.blocker).toMatchObject({ blocking: 0, totalBlocking: 1 });
    expect(out.after).toEqual([Issues.NO_DEPENDENCIES, Issues.NO_DEPENDENCIES]);
  });

  it("changes nothing when linked twice, and all or none when one is refused", async () => {
    const out = await withCollab((access) => {
      const [a, b] = [open(access, "a"), open(access, "b")];
      change(access, a, [b]);
      const twice = change(access, a, [b]).dependencies.totalBlockedBy;
      const c = open(access, "c");
      const refused = [
        thrown(() => change(access, a, [c, a])),
        thrown(() => change(access, a, [c, 999])),
        thrown(() => change(access, a, [], [c])),
        thrown(() =>
          IssuesDeps.changeBlockedBy(
            access,
            reader,
            a,
            { add: [c], remove: [] },
            T0 + 3,
          ),
        ),
      ];
      return { twice, refused, after: counts(access, a).totalBlockedBy };
    });
    expect(out.twice).toBe(1);
    expect(out.refused).toMatchObject([
      { status: 422 },
      { status: 404 },
      { status: 404 },
      { status: 403 },
    ]);
    expect(out.after).toBe(1);
  });

  it("refuses a link that would make a loop, of two issues or through others, and says which", async () => {
    const out = await withCollab((access) => {
      const [a, b, c, d] = ["a", "b", "c", "d"].map((t) => open(access, t));
      if (a === undefined || b === undefined || c === undefined || d === undefined)
        throw new Error("four issues");
      change(access, a, [b]);
      change(access, b, [c]);
      return {
        two: thrown(() => change(access, b, [a])),
        three: thrown(() => change(access, c, [a])),
        // All or none: the one before it in the same change isn't made either.
        allOrNone: thrown(() => change(access, c, [d, a])),
        dAfter: counts(access, c).totalBlockedBy,
        // Beside a loop, not in one: linked.
        beside: change(access, d, [a]).dependencies.totalBlockedBy,
      };
    });
    expect(out.two).toMatchObject({ status: 422 });
    expect(JSON.stringify(out.two)).toContain("would be a loop");
    expect(out.three).toMatchObject({ status: 422 });
    expect(JSON.stringify(out.three)).toContain("through other issues");
    expect(out.allOrNone).toMatchObject({ status: 422 });
    expect(out.dAfter).toBe(0);
    expect(out.beside).toBe(1);
  });

  it("follows at most MAX_LOOP_WALK issues looking for a loop, and links past them", async () => {
    const out = await withCollab((access) => {
      const chain = Array.from({ length: Issues.MAX_LOOP_WALK + 2 }, (_, i) =>
        open(access, "n" + String(i)),
      );
      const { sql } = access.context;
      for (let i = 1; i < chain.length; i++)
        IssuesSql.insertDependency(sql, chain[i] ?? 0, chain[i - 1] ?? 0, T0);
      const first = chain[0] ?? 0;
      const last = chain.at(-1) ?? 0;
      return {
        far: IssuesSql.blocksThrough(sql, first, last, Issues.MAX_LOOP_WALK),
        near: IssuesSql.blocksThrough(sql, first, chain[5] ?? 0, Issues.MAX_LOOP_WALK),
      };
    });
    expect(out).toEqual({ far: "unknown", near: "yes" });
  });

  it("holds at most MAX_DEPENDENCIES each way", async () => {
    const out = await withCollab((access) => {
      const a = open(access, "a");
      const others = Array.from(
        { length: Issues.MAX_DEPENDENCIES + 1 },
        (_, i) => open(access, "b" + String(i)),
      );
      const last = others.at(-1) ?? 0;
      change(access, a, others.slice(0, -1));
      for (const n of others.slice(0, -1)) change(access, n, [last]);
      return [
        thrown(() => change(access, a, [last])),
        thrown(() => change(access, open(access, "c"), [last])),
      ];
    });
    expect(out).toMatchObject([{ status: 422 }, { status: 422 }]);
  });
});
