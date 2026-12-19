// Dependencies with issues in other repositories over real DO SQL (issues-deps-away.ts): each end kept
// and counted, its rules (triage, the direct loop, another owner's issue only while this repository is
// public), a close or reopen told to each end elsewhere with ids and state only, what the other end
// tells this one, and a repository turned private dropping its ends with other owners a page at a time.
import { describe, expect, it } from "vitest";
import * as IssuesDepsAway from "../src/issues/issues-deps-away.ts";
import { ISSUES_ROUTES } from "../src/issues/issues-routes.ts";
import { declared } from "./rows-of.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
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
const OTHER = 777;

function open(access: Repo.ContextAccess, title: string): number {
  return IssuesOps.openIssue(
    access,
    owner,
    { create: { title }, mentions: [] },
    T0,
  ).number;
}

function messages(
  access: Repo.ContextAccess,
  type: string,
): IssuesDepsAway.DepsAwayMessage[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as IssuesDepsAway.DepsAwayMessage);
}

function clear(access: Repo.ContextAccess): void {
  access.context.sql.exec("DELETE FROM actor_queue");
}

function setState(
  access: Repo.ContextAccess,
  number: number,
  state: "open" | "closed",
  now: number,
): void {
  IssuesOps.editIssue(
    access,
    owner,
    { number, patch: { state }, mentions: [] },
    now,
  );
}

const counts = (access: Repo.ContextAccess, n: number) =>
  IssuesOps.mustIssue(access, n).dependencies;

describe("dependencies with issues in other repositories", () => {
  it("keeps and counts each end, refuses the direct loop and what triage can't do, and is idempotent", async () => {
    const out = await withCollab((access) => {
      const me = access.context.entity.repoId;
      const a = open(access, "a");
      const b = open(access, "b");
      // `a` blocks #5 elsewhere, which is open: the blocker's end.
      const blocks = IssuesDepsAway.addAway(
        access,
        owner,
        a,
        {
          side: "blocking",
          other: { repoId: OTHER, number: 5 },
          open: true,
          otherOwner: false,
        },
        T0 + 1,
      );
      const again = IssuesDepsAway.addAway(
        access,
        owner,
        a,
        {
          side: "blocking",
          other: { repoId: OTHER, number: 5 },
          open: true,
          otherOwner: false,
        },
        T0 + 2,
      );
      // #5 can't then block `a`: a loop of two.
      const loop = thrown(() =>
        IssuesDepsAway.addAway(
          access,
          owner,
          a,
          {
            side: "blocked_by",
            other: { repoId: OTHER, number: 5 },
            open: true,
            otherOwner: false,
          },
          T0 + 2,
        ),
      ).message;
      // `b` is blocked by a closed #6: counted in its total, not in its open.
      IssuesDepsAway.addAway(
        access,
        owner,
        b,
        {
          side: "blocked_by",
          other: { repoId: OTHER, number: 6 },
          open: false,
          otherOwner: false,
        },
        T0 + 3,
      );
      const byReader = thrown(() =>
        IssuesDepsAway.addAway(
          access,
          reader,
          b,
          {
            side: "blocked_by",
            other: { repoId: OTHER, number: 7 },
            open: true,
            otherOwner: false,
          },
          T0 + 3,
        ),
      ).status;
      const here = thrown(() =>
        IssuesDepsAway.addAway(
          access,
          owner,
          b,
          {
            side: "blocked_by",
            other: { repoId: me, number: a },
            open: true,
            otherOwner: false,
          },
          T0 + 3,
        ),
      ).status;
      const none = thrown(() =>
        IssuesDepsAway.addAway(
          access,
          owner,
          99,
          {
            side: "blocked_by",
            other: { repoId: OTHER, number: 7 },
            open: true,
            otherOwner: false,
          },
          T0 + 3,
        ),
      ).status;
      return {
        blocks: blocks.dependencies,
        again: again.dependencies,
        loop,
        b: counts(access, b),
        byReader,
        here,
        none,
        told: messages(access, "issues/dep-tell").length,
      };
    });
    expect(out.blocks).toEqual({
      blockedBy: 0,
      blocking: 1,
      totalBlockedBy: 0,
      totalBlocking: 1,
    });
    expect(out.again).toEqual(out.blocks);
    expect(out.loop).toMatch(/loop/);
    expect(out.b).toEqual({
      blockedBy: 0,
      blocking: 0,
      totalBlockedBy: 1,
      totalBlocking: 0,
    });
    expect(out.byReader).toBe(403);
    expect(out.here).toBe(422);
    expect(out.none).toBe(404);
    expect(out.told).toBe(0);
  });

  it("tells each end elsewhere of a close and a reopen, ids and state only, and follows what the other end tells", async () => {
    const out = await withCollab((access) => {
      const me = access.context.entity.repoId;
      const a = open(access, "a");
      const quiet = open(access, "quiet");
      for (const n of [5, 6])
        IssuesDepsAway.addAway(
          access,
          owner,
          a,
          {
            side: "blocking",
            other: { repoId: OTHER, number: n },
            open: true,
            otherOwner: false,
          },
          T0 + 1,
        );
      clear(access);
      // A close: one issues/dep-state, which the step fans out, one issues/dep-tell an end.
      setState(access, a, "closed", T0 + 2);
      setState(access, quiet, "closed", T0 + 2);
      const states = messages(access, "issues/dep-state");
      for (const m of states)
        if (m.type === "issues/dep-state") IssuesDepsAway.stateStep(access, m);
      const tells = messages(access, "issues/dep-tell");
      // Told by #5 that it closed: `b`, which it blocks, is no longer blocked by an open one.
      const b = open(access, "b");
      IssuesDepsAway.addAway(
        access,
        owner,
        b,
        {
          side: "blocked_by",
          other: { repoId: OTHER, number: 5 },
          open: true,
          otherOwner: false,
        },
        T0 + 3,
      );
      const before = counts(access, b);
      const kept = IssuesDepsAway.toldState(
        access,
        b,
        "blocked_by",
        { repoId: OTHER, number: 5 },
        false,
      );
      const after = counts(access, b);
      const unknown = IssuesDepsAway.toldState(
        access,
        b,
        "blocked_by",
        { repoId: OTHER, number: 8 },
        false,
      );
      // Told that #5 dropped it: gone, nothing told back.
      clear(access);
      const dropped = IssuesDepsAway.dropAway(
        access,
        "told",
        b,
        "blocked_by",
        { repoId: OTHER, number: 5 },
        T0 + 4,
      );
      const droppedAgain = IssuesDepsAway.dropAway(
        access,
        "told",
        b,
        "blocked_by",
        { repoId: OTHER, number: 5 },
        T0 + 4,
      );
      const toldBack = messages(access, "issues/dep-tell").length;
      // Dropped here: the other end told; and 404 when it isn't kept.
      IssuesDepsAway.dropAway(
        access,
        owner,
        a,
        "blocking",
        { repoId: OTHER, number: 6 },
        T0 + 5,
      );
      const dropTell = messages(access, "issues/dep-tell");
      const missing = thrown(() =>
        IssuesDepsAway.dropAway(
          access,
          owner,
          a,
          "blocking",
          { repoId: OTHER, number: 6 },
          T0 + 5,
        ),
      ).status;
      return {
        me,
        a,
        states,
        tells,
        before,
        kept,
        after,
        unknown,
        dropped,
        droppedAgain,
        toldBack,
        dropTell,
        missing,
        aAfter: counts(access, a),
        b: counts(access, b),
      };
    });
    expect(out.states).toEqual([{ type: "issues/dep-state", number: out.a }]);
    expect(out.tells).toEqual(
      [6, 5].map((n) => ({
        type: "issues/dep-tell",
        to: { repoId: OTHER, number: n },
        side: "blocked_by",
        from: { repoId: out.me, number: out.a },
        open: false,
      })),
    );
    expect(out.before).toEqual({
      blockedBy: 1,
      blocking: 0,
      totalBlockedBy: 1,
      totalBlocking: 0,
    });
    expect(out.kept).toBe(true);
    expect(out.after).toEqual({
      blockedBy: 0,
      blocking: 0,
      totalBlockedBy: 1,
      totalBlocking: 0,
    });
    expect(out.unknown).toBe(false);
    expect([out.dropped, out.droppedAgain, out.toldBack]).toEqual([
      true,
      false,
      0,
    ]);
    expect(out.b).toEqual({
      blockedBy: 0,
      blocking: 0,
      totalBlockedBy: 0,
      totalBlocking: 0,
    });
    expect(out.dropTell).toEqual([
      {
        type: "issues/dep-tell",
        to: { repoId: OTHER, number: 6 },
        side: "blocked_by",
        from: { repoId: out.me, number: out.a },
      },
    ]);
    expect(out.missing).toBe(404);
    // `a` closed still blocks #5, which is open as far as this end knows.
    expect(out.aAfter).toEqual({
      blockedBy: 0,
      blocking: 1,
      totalBlockedBy: 0,
      totalBlocking: 1,
    });
  });

  it("records each end's own events, the other issue by number and repository only, a told removal with no actor", async () => {
    const out = await withCollab((access) => {
      const a = open(access, "a");
      const other = { repoId: OTHER, number: 5 };
      IssuesDepsAway.addAway(
        access,
        owner,
        a,
        { side: "blocked_by", other, open: true, otherOwner: false },
        T0 + 1,
      );
      IssuesDepsAway.dropAway(access, "told", a, "blocked_by", other, T0 + 2);
      const rows = IssuesSql.selectEvents(
        access.context.sql,
        access.context.entity.repoId,
        a,
        0,
        50,
      ).items;
      return {
        types: eventTypes(access).filter((t) => t.includes("blocked_by")),
        timeline: rows
          .filter((e) => e.data.event.startsWith("blocked_by"))
          .map((e) => ({ data: e.data, actor: e.actor === null })),
      };
    });
    expect(out.types).toEqual([
      "issues.blocked_by_added",
      "issues.blocked_by_removed",
    ]);
    expect(out.timeline).toEqual([
      {
        data: { event: "blocked_by_added", issue: 5, repoId: OTHER },
        actor: false,
      },
      {
        data: { event: "blocked_by_removed", issue: 5, repoId: OTHER },
        actor: true,
      },
    ]);
  });

  it("tells the other end again when this issue changed between the two writes", async () => {
    const out = await withCollab((access) => {
      const b = open(access, "b");
      setState(access, b, "closed", T0 + 1);
      clear(access);
      // The blocker's end was told `b` is open; it closed meanwhile.
      IssuesDepsAway.addAway(
        access,
        owner,
        b,
        {
          side: "blocked_by",
          other: { repoId: OTHER, number: 5 },
          open: true,
          otherOwner: false,
          told: true,
        },
        T0 + 2,
      );
      return {
        b,
        tells: messages(access, "issues/dep-tell"),
        me: access.context.entity.repoId,
      };
    });
    expect(out.tells).toEqual([
      {
        type: "issues/dep-tell",
        to: { repoId: OTHER, number: 5 },
        side: "blocking",
        from: { repoId: out.me, number: out.b },
        open: false,
      },
    ]);
  });

  it("blocks another owner's issue only while public, and turned private drops those ends a page at a time, telling each", async () => {
    const out = await withCollab((access) => {
      const ctx = access.context;
      const a = open(access, "a");
      const b = open(access, "b");
      const pages = IssuesDepsAway.PRIVATE_PAGE + 1;
      // `a` blocks PRIVATE_PAGE + 1 of another owner's issues, and one of this owner's.
      for (let n = 1; n <= pages; n++)
        IssuesDepsAway.addAway(
          access,
          owner,
          a,
          {
            side: "blocking",
            other: { repoId: OTHER, number: n },
            open: true,
            otherOwner: true,
          },
          T0 + 1,
        );
      IssuesDepsAway.addAway(
        access,
        owner,
        b,
        {
          side: "blocking",
          other: { repoId: OTHER + 1, number: 1 },
          open: true,
          otherOwner: false,
        },
        T0 + 1,
      );
      clear(access);
      ctx.entity = { ...ctx.entity, visibility: "private" };
      // Private: no new end with another owner's issue (as no such issue), and a close tells only this owner's.
      const refused = thrown(() =>
        IssuesDepsAway.addAway(
          access,
          owner,
          b,
          {
            side: "blocking",
            other: { repoId: OTHER, number: 99 },
            open: true,
            otherOwner: true,
          },
          T0 + 2,
        ),
      ).status;
      setState(access, a, "closed", T0 + 2);
      setState(access, b, "closed", T0 + 2);
      for (const m of messages(access, "issues/dep-state"))
        if (m.type === "issues/dep-state") IssuesDepsAway.stateStep(access, m);
      const stateTells = messages(access, "issues/dep-tell").map((m) =>
        m.type === "issues/dep-tell" ? m.to : null,
      );
      clear(access);
      // The turn: a page dropped and told, and the next page enqueued; then the rest.
      IssuesDepsAway.turnedPrivate(ctx, T0 + 3);
      IssuesDepsAway.privateStep(access);
      const first = {
        tells: messages(access, "issues/dep-tell").length,
        next: messages(access, "issues/deps-private").length,
        a: counts(access, a),
      };
      clear(access);
      IssuesDepsAway.privateStep(access);
      const second = {
        tells: messages(access, "issues/dep-tell").length,
        next: messages(access, "issues/deps-private").length,
        a: counts(access, a),
        b: counts(access, b),
      };
      // Public again before a step: it stops.
      clear(access);
      IssuesDepsAway.addAway(
        access,
        owner,
        a,
        {
          side: "blocked_by",
          other: { repoId: OTHER, number: 50 },
          open: true,
          otherOwner: true,
        },
        T0 + 4,
      );
      ctx.entity = { ...ctx.entity, visibility: "public" };
      IssuesDepsAway.privateStep(access);
      return {
        refused,
        stateTells,
        first,
        second,
        kept: IssuesSql.selectDependenciesAway(ctx.sql, a).length,
      };
    });
    expect(out.refused).toBe(404);
    expect(out.stateTells).toEqual([{ repoId: OTHER + 1, number: 1 }]);
    expect(out.first).toEqual({
      tells: IssuesDepsAway.PRIVATE_PAGE,
      next: 1,
      a: { blockedBy: 0, blocking: 1, totalBlockedBy: 0, totalBlocking: 1 },
    });
    expect(out.second).toEqual({
      tells: 1,
      next: 0,
      a: { blockedBy: 0, blocking: 0, totalBlockedBy: 0, totalBlocking: 0 },
      b: { blockedBy: 0, blocking: 1, totalBlockedBy: 0, totalBlocking: 1 },
    });
    expect(out.kept).toBe(1);
  });
});

/** The rows `fn` reads and writes in this object's SQL, counted from each statement's cursor. */
function rowsIn(
  access: Repo.ContextAccess,
  fn: () => unknown,
): { read: number; written: number } {
  const proto = Object.getPrototypeOf(access.context.sql) as object;
  const exec: unknown = Reflect.get(proto, "exec");
  if (typeof exec !== "function") throw new Error("no SqlStorage.exec");
  const cursors: { rowsRead: number; rowsWritten: number }[] = [];
  Reflect.set(proto, "exec", function (this: object, ...args: unknown[]) {
    const c = Reflect.apply(exec, this, args) as {
      rowsRead: number;
      rowsWritten: number;
    };
    cursors.push(c);
    return c;
  });
  try {
    fn();
  } finally {
    Reflect.set(proto, "exec", exec);
  }
  return {
    read: cursors.reduce((s, c) => s + c.rowsRead, 0),
    written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
  };
}

describe("rows, within what each route and message declares", () => {
  it("measures each end's writes", async () => {
    const out = await withCollab((access) => {
      const a = open(access, "a");
      for (let n = 1; n <= 30; n++) open(access, "x" + String(n));
      const other = { repoId: OTHER, number: 5 };
      const add = rowsIn(access, () =>
        IssuesDepsAway.addAway(
          access,
          owner,
          a,
          { side: "blocked_by", other, open: true, otherOwner: false },
          T0 + 1,
        ),
      );
      const drop = rowsIn(access, () =>
        IssuesDepsAway.dropAway(access, owner, a, "blocked_by", other, T0 + 2),
      );
      IssuesDepsAway.addAway(
        access,
        owner,
        a,
        { side: "blocked_by", other, open: true, otherOwner: false },
        T0 + 3,
      );
      const told = rowsIn(access, () =>
        IssuesDepsAway.toldState(access, a, "blocked_by", other, false),
      );
      const toldDrop = rowsIn(access, () =>
        IssuesDepsAway.dropAway(access, "told", a, "blocked_by", other, T0 + 4),
      );
      for (let n = 1; n <= 50; n++)
        IssuesDepsAway.addAway(
          access,
          owner,
          a,
          {
            side: "blocking",
            other: { repoId: OTHER, number: n },
            open: true,
            otherOwner: true,
          },
          T0 + 5,
        );
      const state = rowsIn(access, () =>
        IssuesDepsAway.stateStep(access, {
          type: "issues/dep-state",
          number: a,
        }),
      );
      access.context.entity = {
        ...access.context.entity,
        visibility: "private",
      };
      const page = rowsIn(access, () => IssuesDepsAway.privateStep(access));
      return { add, drop, told, toldDrop, state, page };
    });
    const within = (
      used: { read: number; written: number },
      ceiling: { read: number; written: number },
    ) => used.read <= ceiling.read && used.written <= ceiling.written;
    const route = (method: string, path: string) =>
      declared(ISSUES_ROUTES, method, path);
    expect(
      within(
        out.add,
        route("PUT", "/issues/:number(\\d+)/dependencies-elsewhere"),
      ),
    ).toBe(true);
    expect(
      within(
        out.drop,
        route("DELETE", "/issues/:number(\\d+)/dependencies-elsewhere"),
      ),
    ).toBe(true);
    expect(
      within(out.told, route("POST", "/issues/:number(\\d+)/dependency-link")),
    ).toBe(true);
    expect(
      within(
        out.toldDrop,
        route("POST", "/issues/:number(\\d+)/dependency-link"),
      ),
    ).toBe(true);
    const policy = IssuesDepsAway.depsAwayPolicies;
    expect(
      within(
        out.state,
        policy["issues/dep-state"].rows ?? { read: 0, written: 0 },
      ),
    ).toBe(true);
    expect(
      within(
        out.page,
        policy["issues/deps-private"].rows ?? { read: 0, written: 0 },
      ),
    ).toBe(true);
  });
});
