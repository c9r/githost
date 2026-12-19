// The issues aspect's ops and storage over real DO SQL: numbers, permissions per field, labels,
// milestones, comments, the timeline, list paging, and undo (versions, tombstones, restore, purge).
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { RESTORE_WINDOW_MS, listVersions } from "@githost/lib/versions";
import { describe, expect, it } from "vitest";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import { actingOf } from "../src/repo/acting.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesSubs from "../src/issues/issues-subs.ts";
import * as Issues from "../src/issues/issues.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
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
import * as ReplicationOps from "../src/replication/replication-ops.ts";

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
    // A label named for the first time is created, with its own event.
    expect(out.types).toEqual([
      "issues.opened",
      "issues.label_created",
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

describe("issues: promoting a checklist item", () => {
  it("opens an issue and names it on the item's line, for the author or triage, or changes nothing", async () => {
    const body =
      "Plan:\r\n\r\n```\r\n- [ ] Ship it\r\n```\r\n- [x] Ship it\r\n- [ ] Ship it\r\n* [ ] Tell them\r\n";
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Epic", body }, mentions: [] },
        T0,
      ).number;
      const promote = (who: Issues.Acting, promotion: Issues.Promotion) =>
        IssuesSubs.promoteItem(
          access,
          who,
          { number: n, promotion, mentions: [] },
          T0 + 1,
        );
      const made = promote(person, { item: " Ship it " });
      const child = IssuesOps.mustIssue(access, made.number ?? 0);
      const after = IssuesOps.mustIssue(access, n).body;
      const types = eventTypes(access);
      const refused = [
        thrown(() => promote(other, { item: "Tell them" })).status,
        thrown(() => promote(person, { item: "Ship it" })).status,
        thrown(() => promote(person, { item: "Tell them", title: " " })).status,
      ];
      return {
        made,
        child,
        after,
        types,
        refused,
        unchanged: IssuesOps.mustIssue(access, n).body === after,
        next: IssuesSql.allocateNumber(sql, "issue", null, T0 + 2),
        timeline: IssuesSql.selectEvents(
          sql,
          access.context.entity.repoId,
          child.number,
          0,
          10,
        ),
        prior: listVersions(
          sql,
          IssuesSql.VERSIONS_TABLE,
          "issue/" + String(n) + "/body",
          { limit: 10 },
        ),
      };
    });
    // An author may promote their issue's item; a sub-issue takes triage, so this one isn't.
    expect(out.made).toEqual({
      number: 2,
      path: null,
      commit: null,
      parentRefused: "sub-issues need triage access",
    });
    expect(out.child).toMatchObject({
      title: "Ship it",
      body: "",
      state: "open",
      author: { accountId: PERSON },
    });
    // The first unticked item only: not the fenced line, nor the ticked one.
    expect(out.after).toBe(
      body.replace(
        "- [x] Ship it\r\n- [ ] Ship it",
        "- [x] Ship it\r\n- Ship it (#2)",
      ),
    );
    expect(out.types).toEqual([
      "issues.opened",
      "issues.opened",
      // The new issue's subscribers hear it was named from the item's issue.
      "issues.cross_referenced",
      "issues.edited",
    ]);
    expect(out.refused).toEqual([403, 422, 422]);
    // A refusal takes back the issue it had opened, number and all.
    expect([out.unchanged, out.next]).toEqual([true, 3]);
    expect(JSON.stringify(out.timeline)).toContain("cross-referenced");
    expect(out.prior).toHaveLength(1);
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
          1001,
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

describe("issues: two people editing the same text", () => {
  it("refuses an edit whose text changed since it was read, whole, and takes one that says what's there now", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Wrap", body: "One\nline" }, mentions: [] },
        T0,
      ).number;
      const edit = (patch: Issues.Patch, at: number) =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch, mentions: [] },
          T0 + at,
        );
      // A form sends its line endings as CRLF: the same text, so no conflict.
      edit({ body: "Theirs", bodyWas: "One\r\nline" }, 1);
      const refused = thrown(() =>
        edit(
          {
            title: "Mine",
            titleWas: "Wrap",
            body: "Mine",
            bodyWas: "One\nline",
          },
          2,
        ),
      ).status;
      const kept = IssuesOps.mustIssue(access, n);
      // What's there already, from an old copy, is no conflict.
      edit({ body: "Theirs", bodyWas: "One\nline" }, 3);
      const saved = edit({ body: "Mine", bodyWas: "Theirs" }, 4);
      const title = thrown(() =>
        edit({ title: "Late", titleWas: "Before" }, 5),
      ).status;
      // GitHub's API says no `was`, and replaces what's there.
      const plain = edit({ title: "Plain" }, 6);
      return { refused, kept, saved, title, plain };
    });
    expect(out.refused).toBe(409);
    expect([out.kept.title, out.kept.body]).toEqual(["Wrap", "Theirs"]);
    expect(out.saved.body).toBe("Mine");
    expect(out.title).toBe(409);
    expect(out.plain.title).toBe("Plain");
  });

  it("refuses a comment's edit the same way", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Wrap" }, mentions: [] },
        T0,
      ).number;
      const commentId = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "First", mentions: [] },
        T0 + 1,
      ).commentId;
      const edit = (body: string, bodyWas: string | undefined, at: number) =>
        IssuesOps.editComment(
          access,
          owner,
          { commentId, body, bodyWas, mentions: [] },
          T0 + at,
        ).body;
      return [
        edit("Second", "First", 2),
        thrown(() => edit("Mine", "First", 3)).status,
        edit("Mine", "Second", 4),
        edit("Any", undefined, 5),
      ];
    });
    expect(out).toEqual(["Second", 409, "Mine", "Any"]);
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
      const numbered = (skip: number) =>
        IssuesSql.list(sql, 1001, { direction: "asc" }, 2, skip);
      const third = numbered(4);
      return {
        first: first.items.map((i) => i.number),
        second: second.items.map((i) => i.number),
        numbered: numbered(2),
        third: { items: third.items.map((i) => i.number), next: third.next },
        past: numbered(6),
        cursor: second.next,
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
    // A page by its number is the same page, with the same cursor after it.
    expect(out.numbered.items.map((i) => i.number)).toEqual([3, 4]);
    expect(out.numbered.next).toBe(out.cursor);
    expect(out.third).toEqual({ items: [5], next: null });
    expect(out.past).toMatchObject({ items: [], next: null });
    expect(out.even).toEqual([5, 3, 1]);
    expect(out.assigned).toEqual([5]);
    expect(out.unassigned).toBe(4);
  });
});

describe("issues: the repository's comments", () => {
  it("lets a comment be edited by its author or triage, and by no other reader", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "A" }, mentions: [] },
        T0,
      ).number;
      const { commentId } = IssuesOps.commentOn(
        access,
        person,
        { number: n, body: "mine", mentions: [] },
        T0 + 1,
      );
      const edit = (who: Issues.Acting, body: string, at: number): string =>
        IssuesOps.editComment(
          access,
          who,
          { commentId, body, mentions: [] },
          at,
        ).body;
      return {
        stranger: thrown(() => edit(other, "theirs", T0 + 2)).status,
        kept: IssuesSql.selectCommentRow(access.context.sql, commentId)?.body,
        author: edit(person, "still mine", T0 + 3),
        triage: edit(acting(OTHER, "triage"), "tidied", T0 + 4),
      };
    });
    expect(out).toEqual({
      stranger: 403,
      kept: "mine",
      author: "still mine",
      triage: "tidied",
    });
  });

  it("pages every issue's live comments by id, oldest first, and leaves a deleted one out", async () => {
    const out = await withCollab((access) => {
      const open = (title: string, at: number): number =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title }, mentions: [] },
          at,
        ).number;
      const a = open("A", T0);
      const b = open("B", T0 + 1);
      const say = (number: number, body: string, at: number): number =>
        IssuesOps.commentOn(access, owner, { number, body, mentions: [] }, at)
          .commentId;
      say(a, "one", T0 + 2);
      const gone = say(b, "two", T0 + 3);
      say(a, "three", T0 + 4);
      say(b, "four", T0 + 5);
      IssuesOps.deleteComment(access, owner, gone, T0 + 6);
      const sql = access.context.sql;
      const first = IssuesSql.selectRepoComments(sql, 1001, 0, 2);
      const rest = IssuesSql.selectRepoComments(
        sql,
        1001,
        Number(first.next),
        2,
      );
      return {
        first: first.items.map((c) => [c.issue, c.body]),
        rest: rest.items.map((c) => [c.issue, c.body]),
        next: rest.next,
      };
    });
    expect(out.first).toEqual([
      [1, "one"],
      [1, "three"],
    ]);
    expect(out.rest).toEqual([[2, "four"]]);
    expect(out.next).toBeNull();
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
      const armed = queued(access).filter((m) => m.type === "issues/sweep");
      const stored = StoredSql.select(sql).bytes;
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
        stored,
        storedAfter: StoredSql.select(sql).bytes,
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
    // Kept versions count in the repository's stored bytes until the sweep takes them off.
    expect(out.stored).toBe(out.late.bytes);
    expect(out.storedAfter).toBe(0);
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
        app: null,
        via: null,
        viaApp: null,
      });
      const answer = (accountId: number, role: "read" | "write") => ({
        role,
        inside: true,
        subject: subject(accountId),
        pushes: true,
        withheld: [],
        bypass: null,
        skipped: [],
        act: actOf(accountId, null, { role }),
        teams: [],
        on: () => null,
        refs: [],
        paths: pathGate([]),
      });
      return [
        actingOf(access, answer(11, "write")).relation,
        actingOf(access, answer(PERSON, "write")).relation,
        actingOf(access, answer(OTHER, "read")).relation,
      ];
    });
    expect(out).toEqual(["owner", "collaborator", "none"]);
  });

  it("refuses a caller with no account with a 401, as main's needUser did, not a 500", async () => {
    const status = await withCollab((access) => {
      try {
        actingOf(access, {
          role: "write",
          inside: true,
          subject: {
            accountId: null,
            ownerId: null,
            login: null,
            kind: "user" as const,
            chain: [],
            app: null,
            via: null,
            viaApp: null,
          },
          pushes: true,
          withheld: [],
          bypass: null,
          skipped: [],
          act: Acts.nobody,
          teams: [],
          on: () => null,
          refs: [],
          paths: pathGate([]),
        });
        return "let through";
      } catch (e) {
        return e instanceof HttpError ? e.status : "not an HttpError";
      }
    });
    expect(status).toBe(401);
  });
});

describe("issues: the page read", () => {
  it("windows a long timeline into head, middle slice and tail, in time order", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Long", labels: ["bug"] }, mentions: [] },
        T0,
      ).number;
      for (let i = 1; i <= 100; i++)
        IssuesOps.commentOn(
          access,
          person,
          { number: n, body: "c" + String(i), mentions: [] },
          T0 + i,
        );
      return {
        plain: IssuesOps.readIssuePage(access, owner, n, {}).timeline,
        sliced: IssuesOps.readIssuePage(access, null, n, { timelineFrom: 30 })
          .timeline,
        late: IssuesOps.readIssuePage(access, null, n, { timelineFrom: 95 })
          .timeline.middle,
      };
    });
    const label = (item: { kind: string }): string =>
      item.kind === "comment" ? "comment" : "event";
    // One labeled event at T0, then 100 comments.
    expect(out.plain.total).toBe(101);
    expect(out.plain.head.length).toBe(20);
    expect(label(out.plain.head[0] ?? { kind: "" })).toBe("event");
    expect(out.plain.middle).toBeNull();
    expect(out.plain.tailFrom).toBe(81);
    expect(out.plain.tail.length).toBe(20);
    const bodies = (items: readonly { kind: string }[]): string[] =>
      items.flatMap((item) =>
        "comment" in item &&
        typeof item.comment === "object" &&
        item.comment !== null &&
        "body" in item.comment &&
        typeof item.comment.body === "string"
          ? [item.comment.body]
          : [],
      );
    expect(bodies(out.plain.tail).at(-1)).toBe("c100");
    expect(out.sliced.middle?.from).toBe(30);
    expect(bodies(out.sliced.middle?.items ?? [])).toEqual(
      Array.from({ length: 50 }, (_, i) => "c" + String(30 + i)),
    );
    // A slice never runs into the tail.
    expect(out.late).toEqual({ from: 81, items: [], next: null });
  });

  it("holds a window's bodies to a budget, newest first, and a page of /timeline too", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Wordy" }, mentions: [] },
        T0,
      ).number;
      // 45 comments of 100 characters each, c01 … c45.
      for (let i = 1; i <= 45; i++)
        IssuesOps.commentOn(
          access,
          person,
          {
            number: n,
            body: "c" + String(i).padStart(2, "0") + "x".repeat(97),
            mentions: [],
          },
          T0 + i,
        );
      const window = (
        slice: IssuesSql.SliceFrom | undefined,
        maxBytes: number,
      ) => IssuesSql.selectTimelineWindow(sql, 1001, n, slice, maxBytes);
      const cursor = (text: string | null | undefined) => {
        const c =
          text === null || text === undefined
            ? undefined
            : Issues.parseTimelineCursor(text);
        if (c === undefined) throw new Error("no cursor: " + String(text));
        return c;
      };
      const plain = window(undefined, 2550);
      const sliced = window({ after: cursor(plain.headNext) }, 2550);
      const again = window({ after: cursor(sliced.middle?.next) }, 2550);
      const page = IssuesSql.selectTimeline(sql, 1001, n, null, 10, 350);
      const page2 = IssuesSql.selectTimeline(
        sql,
        1001,
        n,
        cursor(page.next),
        10,
        350,
      );
      // A page at offset 44 (after c44): the last item, and no next.
      let at = page2;
      while (at.next !== null && cursor(at.next).offset < 44)
        at = IssuesSql.selectTimeline(
          sql,
          1001,
          n,
          cursor(at.next),
          44 - cursor(at.next).offset,
          1e9,
        );
      const last = IssuesSql.selectTimeline(
        sql,
        1001,
        n,
        cursor(at.next),
        10,
        350,
      );
      return {
        plain,
        sliced,
        again,
        offsetSlice: window({ offset: 5 }, 2550),
        tight: window(undefined, 150),
        page,
        page2,
        last,
        lastFrom: cursor(at.next).offset,
      };
    });
    const names = (items: readonly Issues.TimelineItem[]): string[] =>
      items.map((item) =>
        item.kind === "comment" ? item.comment.body.slice(0, 3) : "event",
      );
    const range = (a: number, b: number): string[] =>
      Array.from(
        { length: b - a + 1 },
        (_, i) => "c" + String(a + i).padStart(2, "0"),
      );
    // The tail's 20 take 2,000; the head gets the 5 that fit in what's left, and the gap is 5…24.
    expect(out.plain.total).toBe(45);
    expect(names(out.plain.tail)).toEqual(range(26, 45));
    expect(out.plain.tailFrom).toBe(25);
    expect(names(out.plain.head)).toEqual(range(1, 5));
    expect(out.plain.headNext).toMatch(/\.5$/);
    // A slice asked for always makes progress, even with the budget spent, and says where next.
    expect(out.sliced.middle?.from).toBe(5);
    expect(names(out.sliced.middle?.items ?? [])).toEqual(range(6, 6));
    expect(out.sliced.middle?.next).toMatch(/\.6$/);
    expect(out.again.middle?.from).toBe(6);
    expect(names(out.again.middle?.items ?? [])).toEqual(range(7, 7));
    // The older offset slice reads the same.
    expect(out.offsetSlice.middle?.from).toBe(5);
    expect(names(out.offsetSlice.middle?.items ?? [])).toEqual(range(6, 6));
    // The newest item always comes.
    expect(names(out.tight.tail)).toEqual(range(45, 45));
    expect(out.tight.tailFrom).toBe(44);
    expect(out.tight.head).toEqual([]);
    expect(names(out.page.items)).toEqual(range(1, 3));
    expect(out.page.next).toMatch(/\.3$/);
    expect(names(out.page2.items)).toEqual(range(4, 6));
    expect(out.lastFrom).toBe(44);
    expect(names(out.last.items)).toEqual(range(45, 45));
    expect(out.last.next).toBeNull();
  });

  it("pages through comments and events written in the same millisecond in the window's order", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Ties" }, mentions: [] },
        T0,
      ).number;
      // Three instants, each with two comments and two events.
      for (let t = 1; t <= 3; t++)
        for (let k = 0; k < 2; k++) {
          IssuesOps.commentOn(
            access,
            person,
            { number: n, body: "c" + String(t) + String(k), mentions: [] },
            T0 + t,
          );
          IssuesSql.insertEvent(
            sql,
            n,
            null,
            { event: "renamed", from: "e" + String(t) + String(k), to: "x" },
            T0 + t,
          );
        }
      const label = (item: Issues.TimelineItem): string =>
        item.kind === "comment"
          ? item.comment.body
          : item.event.data.event === "renamed"
            ? item.event.data.from
            : "?";
      const window = IssuesSql.selectTimelineWindow(sql, 1001, n, undefined);
      // One item a page, each page after the last's cursor.
      const paged: string[] = [];
      const offsets: number[] = [];
      let after: Issues.TimelineCursor | null = null;
      for (;;) {
        const p = IssuesSql.selectTimeline(sql, 1001, n, after, 1);
        paged.push(...p.items.map(label));
        if (p.next === null) break;
        after = Issues.parseTimelineCursor(p.next) ?? null;
        offsets.push(after?.offset ?? -1);
      }
      return { window: window.head.map(label), paged, offsets };
    });
    // At one time comments come before events, each by id.
    expect(out.window).toEqual([
      "c10",
      "c11",
      "e10",
      "e11",
      "c20",
      "c21",
      "e20",
      "e21",
      "c30",
      "c31",
      "e30",
      "e31",
    ]);
    expect(out.paged).toEqual(out.window);
    expect(out.offsets).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("reads a window from the timeline's two ends, not by sorting the whole of it", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Busy" }, mentions: [] },
        T0,
      ).number;
      for (let i = 1; i <= 1000; i++)
        IssuesOps.commentOn(
          access,
          person,
          { number: n, body: "c" + String(i), mentions: [] },
          T0 + i,
        );
      // Count the rows every statement of the read walks.
      const cursors: { readonly rowsRead: number }[] = [];
      const { sql } = access.context;
      const counted = new Proxy(sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (query: string, ...bindings: unknown[]) => {
            const cursor = target.exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      const rows = (): number => {
        const sum = cursors.reduce((n, c) => n + c.rowsRead, 0);
        cursors.length = 0;
        return sum;
      };
      const window = IssuesSql.selectTimelineWindow(
        counted,
        1001,
        n,
        undefined,
      );
      const windowRows = rows();
      // Page on past item 900 (to 920), then read a page and a slice there, counting only those.
      let next: string | null = window.headNext;
      let deep = window.head.length;
      while (deep < 900 && next !== null) {
        const p = IssuesSql.selectTimeline(
          sql,
          1001,
          n,
          Issues.parseTimelineCursor(next) ?? null,
          100,
        );
        deep += p.items.length;
        next = p.next;
      }
      const there =
        next === null ? undefined : Issues.parseTimelineCursor(next);
      if (there === undefined) throw new Error("no cursor");
      const page = IssuesSql.selectTimeline(counted, 1001, n, there, 50);
      const pageRows = rows();
      const slice = IssuesSql.selectTimelineWindow(counted, 1001, n, {
        after: there,
      });
      const sliceRows = rows();
      return {
        total: window.total,
        head: window.head.length,
        tail: window.tail.length,
        rows: windowRows,
        deep: there.offset,
        page: page.items.length,
        pageRows,
        sliceFrom: slice.middle?.from,
        sliceItems: slice.middle?.items.length,
        sliceRows,
      };
    });
    expect(out).toMatchObject({ total: 1000, head: 20, tail: 20 });
    expect(out.deep).toBe(920);
    expect(out.page).toBe(50);
    // About 2 × 51 keys, and the 50 items with their reactions: nothing walks the 900 before it.
    expect(out.pageRows).toBeLessThan(260);
    expect(out.sliceFrom).toBe(920);
    expect(out.sliceItems).toBe(50);
    // The window's own reads, plus the slice's ~2 × 50 keys and 50 items.
    expect(out.sliceRows - out.rows).toBeLessThan(260);
    // Two counts over the indexes (1,000 entries) and about 40 rows for each end, plus the 40 items
    // and their reactions; sorting the whole timeline once per part read 3,000 more.
    expect(out.rows).toBeLessThan(1400);
  });

  it("says what the caller may do and why not, and folds in the pickers", async () => {
    const out = await withCollab((access) => {
      for (const name of ["bug", "docs", "debt"])
        IssuesOps.saveLabel(access, owner, { name, color: "ededed" }, T0);
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Mine" }, mentions: [] },
        T0 + 1,
      ).number;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 2,
      );
      return {
        author: IssuesOps.readIssuePage(access, person, n, {}),
        stranger: IssuesOps.readIssuePage(access, other, n, {}).viewer.can,
        anonymous: IssuesOps.readIssuePage(access, null, n, {}).viewer,
        picked: IssuesSql.selectLabelPicker(access.context.sql, 1001, "D", 1),
      };
    });
    expect(out.author.viewer.can.edit.allowed).toBe(true);
    expect(out.author.viewer.can.comment).toEqual({
      allowed: false,
      reason: "This conversation is locked to collaborators.",
      hint: "It was locked as too heated.",
    });
    expect(out.author.viewer.can.triage.allowed).toBe(false);
    expect(out.stranger.edit.allowed).toBe(false);
    expect(out.anonymous.account).toBeNull();
    expect(out.anonymous.can.react.hint).toBe("Sign in to take part.");
    expect(out.author.labels.total).toBe(3);
    expect(out.author.labels.items.map((l) => l.name)).toEqual([
      "bug",
      "debt",
      "docs",
    ]);
    expect(out.picked.total).toBe(2);
    expect(out.picked.items.map((l) => l.name)).toEqual(["debt"]);
  });

  it("reads a page of labels in as many rows however many there are, in either order", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const make = (from: number, to: number): void => {
        for (let i = from; i < to; i++)
          IssuesOps.saveLabel(
            access,
            owner,
            { name: "l" + String(i).padStart(4, "0"), color: "ededed" },
            T0,
          );
      };
      /** The rows a page of 10 reads in each order, from the start and past a cursor. */
      const rows = (): number[] => {
        const cursors: { readonly rowsRead: number }[] = [];
        const counted = new Proxy(sql, {
          get(target, key) {
            if (key !== "exec")
              return Reflect.get(target, key, target) as unknown;
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          },
        });
        return (["created", "name"] as const).flatMap((sort) =>
          (["asc", "desc"] as const).flatMap((direction) => {
            const page = (after?: string) => {
              cursors.length = 0;
              const { next } = IssuesSql.selectLabels(
                counted,
                1001,
                after,
                10,
                0,
                { sort, direction },
              );
              return {
                next,
                read: cursors.reduce((n, c) => n + c.rowsRead, 0),
              };
            };
            const first = page();
            return [first.read, page(first.next ?? "").read];
          }),
        );
      };
      make(0, 40);
      const few = rows();
      make(40, 240);
      return { few, many: rows() };
    });
    expect(out.many).toEqual(out.few);
    // The page and the one past it, each by its index and its row, with room for one more each.
    expect(Math.max(...out.many)).toBeLessThanOrEqual(33);
  });

  it("pages labels by name or by when each was made, either way up, from a cursor", async () => {
    const out = await withCollab((access) => {
      for (const name of ["docs", "bug", "debt"])
        IssuesOps.saveLabel(access, owner, { name, color: "ededed" }, T0);
      const sql = access.context.sql;
      const names = (p: { items: readonly { name: string }[] }) =>
        p.items.map((l) => l.name);
      const created = IssuesSql.selectLabels(sql, 1001, undefined, 2, 0, {
        sort: "created",
        direction: "asc",
      });
      return {
        created: names(created),
        next: created.next,
        rest: names(
          IssuesSql.selectLabels(sql, 1001, created.next ?? "", 2, 0, {
            sort: "created",
            direction: "asc",
          }),
        ),
        newest: names(
          IssuesSql.selectLabels(sql, 1001, undefined, 3, 0, {
            sort: "created",
            direction: "desc",
          }),
        ),
        byName: names(IssuesSql.selectLabels(sql, 1001, undefined, 3)),
        nameDesc: names(
          IssuesSql.selectLabels(sql, 1001, "docs", 3, 0, {
            sort: "name",
            direction: "desc",
          }),
        ),
      };
    });
    expect(out.created).toEqual(["docs", "bug"]);
    expect(out.next).toMatch(/^\d+$/);
    expect(out.rest).toEqual(["debt"]);
    expect(out.newest).toEqual(["debt", "bug", "docs"]);
    expect(out.byName).toEqual(["bug", "debt", "docs"]);
    expect(out.nameDesc).toEqual(["debt", "bug"]);
  });

  it("counts open and closed under the list's other filters", async () => {
    const counts = await withCollab((access) => {
      for (const title of ["a", "b", "c"])
        IssuesOps.openIssue(
          access,
          owner,
          {
            create: { title, labels: title === "c" ? [] : ["bug"] },
            mentions: [],
          },
          T0,
        );
      IssuesOps.editIssue(
        access,
        owner,
        { number: 1, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      return {
        all: IssuesSql.list(access.context.sql, 1001, {}, 10).counts,
        bug: IssuesSql.list(
          access.context.sql,
          1001,
          { labels: ["bug"], state: "closed" },
          10,
        ).counts,
      };
    });
    expect(counts.all).toEqual({ open: 2, closed: 1 });
    expect(counts.bug).toEqual({ open: 1, closed: 1 });
  });
});

describe("issues: link facts", () => {
  it("answers which numbers exist and which are pulls, ignoring junk", async () => {
    const facts = await withCollab((access) => {
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "A" }, mentions: [] },
        T0,
      );
      return IssuesSql.selectLinkFacts(access.context.sql, [1, 1, 5, -3, 0.5]);
    });
    expect(facts).toEqual({ issues: [{ number: 1, pull: false }] });
  });
});

describe("issues: a comment's reach", () => {
  it("asks the first five mentioned to look now, whoever comments, with no choice to make", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "T" }, mentions: [] },
        T0,
      ).number;
      const mentions = [21, 22, 23, 24, 25, 26];
      const byWriter = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "@a @b look", mentions },
        T0 + 1,
      );
      const byReader = IssuesOps.commentOn(
        access,
        person,
        { number: n, body: "@a @b look", mentions },
        T0 + 2,
      );
      const plain = IssuesOps.commentOn(
        access,
        owner,
        // Over the excerpt's 280 code points, in characters two UTF-16 units wide.
        { number: n, body: "  " + "🙂".repeat(281), mentions: [] },
        T0 + 3,
      );
      const stored = (id: number) =>
        sql
          .exec<{ reach: string | null }>(
            "SELECT reach FROM issue_comments WHERE comment_id = ?",
            id,
          )
          .one().reach;
      return {
        writer: byWriter.reach,
        writerStored: stored(byWriter.commentId),
        reader: byReader.reach,
        readerStored: stored(byReader.commentId),
        plain: "reach" in plain,
        reread: IssuesSql.selectComment(sql, 1001, byWriter.commentId)?.reach,
        payloads: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'issues.comment_created' ORDER BY seq",
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { reach?: unknown }).reach),
        excerpts: ReplicationOps.pending(access.context)
          .map(
            (r) =>
              JSON.parse(r.event) as {
                kind?: unknown;
                payload?: { excerpt?: unknown };
              },
          )
          .filter((e) => e.kind === "issues.comment_created")
          .map((e) => e.payload?.excerpt),
      };
    });
    // The first five mentioned are asked to look now; the sixth is past the mark.
    const five = [21, 22, 23, 24, 25];
    expect(out.writer).toEqual(
      five.map((accountId) => ({ accountId, act: "now" })),
    );
    expect(out.writerStored).toBe(
      JSON.stringify(Object.fromEntries(five.map((id) => [String(id), "now"]))),
    );
    // A reader's mention asks as a writer's does.
    expect(out.reader).toEqual(out.writer);
    expect(out.readerStored).toBe(out.writerStored);
    expect(out.plain).toBe(false);
    expect(out.reread).toEqual(out.writer);
    expect(out.payloads).toEqual([
      Object.fromEntries(five.map((id) => [String(id), "now"])),
      Object.fromEntries(five.map((id) => [String(id), "now"])),
      undefined,
    ]);
    // The feed's excerpt: the trimmed body, cut at 280 code points and marked when cut.
    expect(out.excerpts).toEqual([
      { text: "@a @b look", truncated: false },
      { text: "@a @b look", truncated: false },
      { text: "🙂".repeat(280), truncated: true },
    ]);
  });
});
