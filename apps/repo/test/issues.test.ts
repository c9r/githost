// The issues aspect's ops and storage over real DO SQL: numbers, permissions per field, labels,
// milestones, comments, the timeline, list paging, and undo (versions, tombstones, restore, purge).
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { RESTORE_WINDOW_MS, listVersions } from "@githost/lib/versions";
import { describe, expect, it } from "vitest";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import { actingOf } from "../src/repo/acting.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import {
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const person = acting(PERSON, "read");
const other = acting(OTHER, "read");

describe("issues: opening", () => {
  it("numbers issues and issue files from one sequence, and drops a reader's labels as GitHub does", async () => {
    const out = await withCollab((access) => {
      const a = IssuesOps.openIssue(
        access,
        owner,
        {
          create: { title: "A", labels: ["bug"], assignees: [PERSON] },
          mentions: [],
        },
        T0,
      );
      const file = IssuesSql.allocateNumber(
        access.context.sql,
        "file",
        "issues/x.md",
        T0,
      );
      const b = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "B", labels: ["bug"] }, mentions: [PERSON] },
        T0 + 1,
      );
      return { a, file, b, types: eventTypes(access) };
    });
    expect([out.a.number, out.file, out.b.number]).toEqual([1, 2, 3]);
    expect(out.a.labels.map((l) => l.name)).toEqual(["bug"]);
    expect(out.a.assignees).toEqual([PERSON]);
    expect(out.a.authorRelation).toBe("owner");
    expect(out.b.labels).toEqual([]);
    expect(out.b.authorRelation).toBe("collaborator");
    expect(out.types).toEqual([
      "issues.opened",
      "issues.labeled",
      "issues.assigned",
      "issues.opened",
    ]);
  });

  it("refuses a blank or overlong title", async () => {
    const out = await withCollab((access) => [
      thrown(() =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title: "  " }, mentions: [] },
          T0,
        ),
      ).status,
      thrown(() =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title: "x".repeat(1025) }, mentions: [] },
          T0,
        ),
      ).status,
    ]);
    expect(out).toEqual([422, 422]);
  });
});

describe("issues: editing", () => {
  it("lets the author edit and close their own, refuses others, and keeps labels to triage", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Mine" }, mentions: [] },
        T0,
      ).number;
      const closed = IssuesOps.editIssue(
        access,
        person,
        {
          number: n,
          patch: {
            title: "Mine, renamed",
            state: "closed",
            stateReason: "not_planned",
          },
          mentions: [],
        },
        T0 + 1,
      );
      return {
        closed,
        otherEdit: thrown(() =>
          IssuesOps.editIssue(
            access,
            other,
            { number: n, patch: { body: "x" }, mentions: [] },
            T0 + 2,
          ),
        ).status,
        ownLabels: thrown(() =>
          IssuesOps.editIssue(
            access,
            person,
            { number: n, patch: { labels: ["bug"] }, mentions: [] },
            T0 + 2,
          ),
        ).status,
        timeline: IssuesSql.selectEvents(
          access.context.sql,
          n,
          0,
          10,
        ).items.map((e) => e.data.event),
      };
    });
    expect(out.closed.title).toBe("Mine, renamed");
    expect(out.closed.state).toBe("closed");
    expect(out.closed.stateReason).toBe("not_planned");
    expect(out.closed.closedBy).toEqual({ accountId: PERSON, ownerId: null });
    expect(out.otherEdit).toBe(403);
    expect(out.ownLabels).toBe(403);
    expect(out.timeline).toEqual(["renamed", "closed"]);
  });

  it("refuses comments on a locked conversation from anyone below write", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Heated" }, mentions: [] },
        T0,
      ).number;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 1,
      );
      return {
        refused: thrown(() =>
          IssuesOps.commentOn(
            access,
            person,
            { number: n, body: "but", mentions: [] },
            T0 + 2,
          ),
        ).status,
        allowed: IssuesOps.commentOn(
          access,
          owner,
          { number: n, body: "Locked.", mentions: [] },
          T0 + 3,
        ).body,
        issue: IssuesSql.select(access.context.sql, 1001, n),
      };
    });
    expect(out.refused).toBe(403);
    expect(out.allowed).toBe("Locked.");
    expect(out.issue?.locked).toBe(true);
    expect(out.issue?.lockReason).toBe("too heated");
    expect(out.issue?.comments).toBe(1);
  });
});

describe("issues: listing", () => {
  it("pages by keyset and filters by label, assignee and pull requests", async () => {
    const out = await withCollab((access) => {
      for (let i = 0; i < 5; i += 1)
        IssuesOps.openIssue(
          access,
          owner,
          {
            create: {
              title: "I" + String(i),
              labels: i % 2 === 0 ? ["even"] : [],
              assignees: i === 4 ? [PERSON] : [],
            },
            mentions: [],
          },
          T0 + i,
        );
      const sql = access.context.sql;
      const first = IssuesSql.list(sql, 1001, { direction: "asc" }, 2);
      const second = IssuesSql.list(
        sql,
        1001,
        { direction: "asc", cursor: first.next ?? "" },
        2,
      );
      return {
        first: first.items.map((i) => i.number),
        second: second.items.map((i) => i.number),
        even: IssuesSql.list(sql, 1001, { labels: ["EVEN"] }, 10).items.map(
          (i) => i.number,
        ),
        assigned: IssuesSql.list(sql, 1001, { assignee: PERSON }, 10).items.map(
          (i) => i.number,
        ),
        unassigned: IssuesSql.list(sql, 1001, { assignee: "none" }, 10).items
          .length,
      };
    });
    expect(out.first).toEqual([1, 2]);
    expect(out.second).toEqual([3, 4]);
    expect(out.even).toEqual([5, 3, 1]);
    expect(out.assigned).toEqual([5]);
    expect(out.unassigned).toBe(4);
  });
});

describe("issues: every change can be undone", () => {
  it("keeps an edited body and restores it as a new version", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "T", body: "first" }, mentions: [] },
        T0,
      ).number;
      IssuesOps.editIssue(
        access,
        person,
        { number: n, patch: { body: "second" }, mentions: [] },
        T0 + 1,
      );
      const thing = "issue/" + String(n) + "/body";
      IssuesOps.restoreVersion(
        access,
        person,
        { thingId: thing, version: 1 },
        T0 + 2,
      );
      return {
        body: IssuesSql.select(access.context.sql, 1001, n)?.body,
        versions: listVersions(
          access.context.sql,
          IssuesSql.VERSIONS_TABLE,
          thing,
          { limit: 10 },
        ).map((v) => v.reason),
        stranger: thrown(() =>
          IssuesOps.restoreVersion(
            access,
            other,
            { thingId: thing, version: 2 },
            T0 + 3,
          ),
        ).status,
      };
    });
    expect(out.body).toBe("first");
    expect(out.versions).toEqual(["restore v1", "edit"]);
    expect(out.stranger).toBe(403);
  });

  it("tombstones a deleted comment, restores it, and purges it after the window", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "T" }, mentions: [] },
        T0,
      ).number;
      const c = IssuesOps.commentOn(
        access,
        person,
        { number: n, body: "oops", mentions: [] },
        T0 + 1,
      );
      IssuesOps.deleteComment(access, person, c.commentId, T0 + 2);
      const hidden = IssuesSql.selectComment(sql, 1001, c.commentId);
      const count = IssuesSql.select(sql, 1001, n)?.comments;
      IssuesOps.restoreVersion(
        access,
        person,
        { thingId: "comment/" + String(c.commentId), version: 1 },
        T0 + 3,
      );
      const back = IssuesSql.selectComment(sql, 1001, c.commentId)?.body;
      IssuesOps.deleteComment(access, owner, c.commentId, T0 + 4);
      const armed = queued(access);
      const early = IssuesOps.sweep(access, T0 + 5);
      const kept = IssuesSql.selectCommentRow(sql, c.commentId) !== undefined;
      const late = IssuesOps.sweep(access, T0 + 5 + RESTORE_WINDOW_MS);
      return {
        hidden,
        count,
        back,
        armed,
        early,
        kept,
        late,
        gone: IssuesSql.selectCommentRow(sql, c.commentId),
      };
    });
    expect(out.hidden).toBeUndefined();
    expect(out.count).toBe(0);
    expect(out.back).toBe("oops");
    // Three kept versions arm one sweep, due when the first expires.
    expect(out.armed).toEqual([
      { type: "issues/sweep", scheduled: T0 + 2 + RESTORE_WINDOW_MS },
    ]);
    expect(out.early.next).toBe(T0 + 2 + RESTORE_WINDOW_MS);
    expect(out.kept).toBe(true);
    expect(out.late.bytes).toBeGreaterThan(0);
    expect(out.late.next).toBeNull();
    expect(out.gone).toBeUndefined();
  });

  it("hides a deleted label on every issue and brings it back on all of them", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "A", labels: ["bug"] }, mentions: [] },
        T0,
      ).number;
      const b = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "B", labels: ["bug"] }, mentions: [] },
        T0,
      ).number;
      const label = IssuesSql.selectLabelByName(sql, 1001, "bug");
      IssuesOps.deleteLabel(access, owner, "bug", T0 + 1);
      const hidden = IssuesSql.select(sql, 1001, a)?.labels.length;
      const versionBefore = IssuesSql.select(sql, 1001, b)?.version;
      IssuesOps.restoreVersion(
        access,
        owner,
        { thingId: "label/" + String(label?.labelId ?? 0), version: 1 },
        T0 + 2,
      );
      return {
        hidden,
        refused: thrown(() =>
          IssuesOps.deleteLabel(access, person, "bug", T0 + 3),
        ).status,
        a: IssuesSql.select(sql, 1001, a)?.labels.map((l) => l.name),
        b: IssuesSql.select(sql, 1001, b)?.labels.map((l) => l.name),
        bumped: IssuesSql.select(sql, 1001, b)?.version !== versionBefore,
      };
    });
    expect(out.hidden).toBe(0);
    expect(out.refused).toBe(403);
    expect(out.a).toEqual(["bug"]);
    expect(out.b).toEqual(["bug"]);
    expect(out.bumped).toBe(true);
  });

  it("restores a removed set of labels and a deleted milestone", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const m = IssuesOps.saveMilestone(access, owner, { title: "v1" }, T0);
      const n = IssuesOps.openIssue(
        access,
        owner,
        {
          create: { title: "A", labels: ["x", "y"], milestone: m.number },
          mentions: [],
        },
        T0,
      ).number;
      IssuesOps.labelIssue(access, owner, n, ["x", "y"], "remove", T0 + 1);
      IssuesOps.restoreVersion(
        access,
        owner,
        { thingId: "issue/" + String(n) + "/labels", version: 2 },
        T0 + 2,
      );
      IssuesOps.deleteMilestone(access, owner, m.number, T0 + 3);
      const noMilestone = IssuesSql.select(sql, 1001, n)?.milestone;
      IssuesOps.restoreVersion(
        access,
        owner,
        { thingId: "milestone/" + String(m.number), version: 1 },
        T0 + 4,
      );
      const issue = IssuesSql.select(sql, 1001, n);
      return {
        labels: issue?.labels.map((l) => l.name),
        noMilestone,
        milestone: issue?.milestone?.title,
        open: issue?.milestone?.openIssues,
      };
    });
    expect(out.labels).toEqual(["x", "y"]);
    expect(out.noMilestone).toBeNull();
    expect(out.milestone).toBe("v1");
    expect(out.open).toBe(1);
  });
});

describe("actingOf", () => {
  it("reads the author's relation from can()'s answer and this repository's pulls", async () => {
    const out = await withCollab((access) => {
      const subject = (accountId: number) => ({
        accountId,
        ownerId: null,
        login: null,
        kind: "user" as const,
        chain: [],
      });
      const answer = (accountId: number, role: "read" | "write") => ({
        role,
        subject: subject(accountId),
        bypass: null,
        paths: pathGate([], role, () => false),
      });
      return [
        actingOf(access, answer(11, "write")).relation,
        actingOf(access, answer(PERSON, "write")).relation,
        actingOf(access, answer(OTHER, "read")).relation,
      ];
    });
    expect(out).toEqual(["owner", "collaborator", "none"]);
  });
});
