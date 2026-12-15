// The pulls aspect's ops and storage over real DO SQL: opening (shared numbers), reviews and the
// decision, stale approvals on a push, pending reviews, threads, waiting-on, merging, and undo.
import { describe, expect, it } from "vitest";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  T0,
  acting,
  eventTypes,
  thrown,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const agent = acting(AGENT, "write", OWNER);
const reader = acting(OTHER, "read");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function open(
  access: Repo.ContextAccess,
  head = "feature",
  draft = false,
): Pulls.Stored {
  return PullsOps.openPull(
    access,
    agent,
    {
      create: {
        title: "Wrap the header",
        head: { ref: head, oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
        draft,
      },
      mentions: [],
    },
    T0,
  );
}

describe("pulls: opening", () => {
  it("takes the next number of the one sequence and refuses a second pull for the same branches", async () => {
    const out = await withCollab((access) => {
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      const pull = open(access);
      return {
        issue: issue.number,
        pull,
        again: thrown(() => open(access)).status,
        same: thrown(() =>
          PullsOps.openPull(
            access,
            agent,
            {
              create: {
                title: "x",
                head: { ref: "main", oid: B, repoId: 1001 },
                base: { ref: "main", oid: A, repoId: 1001 },
              },
              mentions: [],
            },
            T0,
          ),
        ).status,
        types: eventTypes(access),
      };
    });
    expect(out.issue).toBe(1);
    expect(out.pull.number).toBe(2);
    expect(out.pull.issue.isPull).toBe(true);
    expect(out.pull.issue.author).toEqual({ accountId: AGENT, ownerId: OWNER });
    expect(out.pull.waitingOn).toEqual({ kind: "reviewers", accounts: [] });
    expect(out.pull.mergeable).toBe("unknown");
    expect(out.again).toBe(422);
    expect(out.same).toBe(422);
    expect(out.types).toEqual(["issues.opened", "pulls.opened"]);
  });

  it("counts open pulls as they open, close, reopen and merge, and never an issue", async () => {
    const counts = await withCollab((access) => {
      const { sql } = access.context;
      const seen: number[] = [IssuesSql.countOpenPulls(sql)];
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      const a = open(access, "one").number;
      const b = open(access, "two").number;
      seen.push(IssuesSql.countOpenPulls(sql));
      const state = (number: number, to: "open" | "closed"): void => {
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state: to }, mentions: [] },
          T0 + 1,
        );
        seen.push(IssuesSql.countOpenPulls(sql));
      };
      state(a, "closed");
      state(a, "closed");
      state(1, "closed");
      state(a, "open");
      PullsOps.recordMerged(access, owner, b, {
        at: T0 + 2,
        by: owner.actor,
        oid: B,
        method: "merge",
      });
      seen.push(IssuesSql.countOpenPulls(sql));
      return seen;
    });
    // None; two pulls (the issue isn't one); a closes; closing it again moves nothing; the issue
    // closing moves nothing; a reopens; b merges.
    expect(counts).toEqual([0, 2, 1, 1, 1, 2, 1]);
  });

  it("makes a draft wait on its author, and ready for review hands it to reviewers", async () => {
    const out = await withCollab((access) => {
      const n = open(access, "feature", true).number;
      const before = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const after = PullsOps.editPull(
        access,
        agent,
        { number: n, patch: { draft: false }, mentions: [] },
        T0 + 1,
      ).waitingOn;
      return { before, after };
    });
    expect(out.before).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.after.kind).toBe("reviewers");
  });
});

describe("pulls: opening by branch name", () => {
  it("reads this repository's tips when the oids are left out, and refuses what it can't read", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?), ('refs/heads/named', ?)",
        A,
        C,
      );
      const asked = (head: Pulls.BranchAsked, base: Pulls.BranchAsked) => () =>
        PullsOps.openPull(
          access,
          agent,
          { create: { title: "By name", head, base }, mentions: [] },
          T0,
        );
      const pull = asked(
        { ref: "named", repoId: 1001 },
        { ref: "main", repoId: 1001 },
      )();
      return {
        head: pull.head.oid,
        base: pull.base.oid,
        noBranch: thrown(
          asked(
            { ref: "missing", repoId: 1001 },
            { ref: "main", repoId: 1001 },
          ),
        ).message,
        forkNoOid: thrown(
          asked({ ref: "named", repoId: 2002 }, { ref: "main", repoId: 1001 }),
        ).message,
        moved: thrown(
          asked(
            { ref: "named", oid: B, repoId: 1001 },
            { ref: "main", repoId: 1001 },
          ),
        ).status,
        foreignBase: thrown(
          asked(
            { ref: "named", oid: B, repoId: 1001 },
            { ref: "main", oid: A, repoId: 2002 },
          ),
        ).message,
      };
    });
    expect(out.head).toBe(C);
    expect(out.base).toBe(A);
    expect(out.noBranch).toBe("head branch missing doesn't exist");
    expect(out.forkNoOid).toBe(
      "head.oid is required for a branch of another repository",
    );
    expect(out.moved).toBe(409);
    expect(out.foreignBase).toBe("base must be a branch of this repository");
  });
});

describe("pulls: reviews", () => {
  it("decides on approval, waits on a merger, and dismisses the approval when the head moves", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const ownApproval = thrown(() =>
        PullsOps.submitReview(access, agent, n, { event: "APPROVE" }, T0 + 1),
      ).status;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 2,
      );
      const approved = PullsSql.select(access.context.sql, 1001, n);
      const verdictsBefore = PullsSql.selectLatestVerdicts(
        access.context.sql,
        n,
        31,
      );
      PullsOps.moveHead(
        access,
        agent,
        {
          number: n,
          head: C,
          base: A,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: false,
          act: agent.act,
        },
        T0 + 3,
      );
      const moved = PullsSql.select(access.context.sql, 1001, n);
      const dismissed = PullsSql.selectReviewRow(
        access.context.sql,
        n,
        review.reviewId,
      )?.state;
      const verdictsAfter = PullsSql.selectLatestVerdicts(
        access.context.sql,
        n,
        31,
      );
      return {
        ownApproval,
        approved,
        moved,
        dismissed,
        verdictsBefore,
        verdictsAfter,
        revisionAfter: PullsSql.selectRevision(access.context.sql, n),
      };
    });
    // What the Tenant's review list carries: each reviewer's latest, at the revision it was given;
    // the head's move makes the pull's revision 2, so the dismissal is plainly not current.
    expect(out.verdictsBefore).toEqual([
      { authorId: OWNER, state: "APPROVED", revision: 1 },
    ]);
    expect(out.verdictsAfter).toEqual([
      { authorId: OWNER, state: "DISMISSED", revision: 1 },
    ]);
    expect(out.revisionAfter).toBe(2);
    expect(out.ownApproval).toBe(422);
    expect(out.approved?.reviewState).toBe("approved");
    expect(out.approved?.waitingOn).toEqual({
      kind: "merger",
      accounts: [OWNER],
    });
    expect(out.moved?.head.oid).toBe(C);
    expect(out.moved?.reviewState).toBe("none");
    expect(out.dismissed).toBe("DISMISSED");
  });

  it("takes turns: a change request waits on the author, the author's reply hands it back", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "REQUEST_CHANGES", body: "Add a test." },
        T0 + 1,
      );
      const waiting = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "Done in words.", mentions: [] },
        T0 + 2,
      );
      PullsOps.refreshWaiting(access, n);
      return {
        waiting,
        answered: PullsSql.select(access.context.sql, 1001, n)?.waitingOn,
      };
    });
    expect(out.waiting).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.answered).toEqual({ kind: "reviewers", accounts: [OWNER] });
  });

  it("orders turns in the same millisecond: a reply stamped with the review's clock still hands the turn back", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const at = T0 + 5;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "REQUEST_CHANGES", body: "Add a test." },
        at,
      );
      const waiting = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const reply = IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "Done.", mentions: [] },
        PullsOps.turnAt(access, n, at),
      );
      PullsOps.refreshWaiting(access, n);
      const answered = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const line = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { body: "And here.", path: "a.ts", line: 1, side: "RIGHT" },
        at,
      );
      const edited = PullsOps.editLineComment(
        access,
        owner,
        line.commentId,
        "And here, please.",
        at,
      );
      return {
        reviewAt: review.submittedAt,
        replyAt: reply.createdAt,
        lineAt: line.createdAt,
        editedAt: edited.updatedAt,
        waiting,
        answered,
        back: PullsSql.select(access.context.sql, 1001, n)?.waitingOn,
      };
    });
    expect(out.reviewAt).toBe(T0 + 5);
    expect(out.replyAt).toBe(T0 + 6);
    expect(out.lineAt).toBe(T0 + 7);
    expect(out.editedAt).toBe(T0 + 8);
    expect(out.waiting).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.answered).toEqual({ kind: "reviewers", accounts: [OWNER] });
    expect(out.back).toEqual({ kind: "author", accounts: [AGENT] });
  });

  it("keeps a pending review to its author and keeps its ids when submitted", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const pending = PullsOps.submitReview(
        access,
        owner,
        n,
        { comments: [{ path: "a.ts", line: 3, body: "Hmm." }] },
        T0 + 1,
      );
      const others = PullsSql.selectReviews(access.context.sql, 1001, n, 0, 10)
        .items.length;
      const otherSees = PullsOps.pendingReview(access, reader, n);
      const comments = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        0,
        10,
      ).items.length;
      const submitted = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        "See inline.",
        T0 + 2,
      );
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        0,
        10,
      ).items;
      return { pending, others, otherSees, comments, submitted, lines };
    });
    expect(out.pending.state).toBe("PENDING");
    expect(out.others).toBe(0);
    expect(out.otherSees).toBeUndefined();
    expect(out.comments).toBe(0);
    expect(out.submitted.reviewId).toBe(out.pending.reviewId);
    expect(out.submitted.state).toBe("COMMENTED");
    expect(out.lines.map((c) => [c.path, c.line, c.reviewId])).toEqual([
      ["a.ts", 3, out.pending.reviewId],
    ]);
  });
});

describe("pulls: threads and merging", () => {
  it("puts a reply where the comment it answers is, whatever it says (a missing pull is 404)", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, side: "LEFT", body: "Why?" },
        T0 + 1,
      );
      const reply = PullsOps.commentOnLine(
        access,
        agent,
        n,
        { path: "", line: 9, body: "Because.", inReplyTo: root.commentId },
        T0 + 2,
      );
      const elsewhere = thrown(() =>
        PullsOps.commentOnLine(
          access,
          agent,
          n + 1,
          { path: "", line: 1, body: "?", inReplyTo: root.commentId },
          T0 + 3,
        ),
      ).status;
      return { reply, elsewhere };
    });
    expect([out.reply.path, out.reply.line, out.reply.side]).toEqual([
      "a.ts",
      1,
      "LEFT",
    ]);
    expect(out.elsewhere).toBe(404);
  });

  it("reads a thread by its root, chained replies too, with `more` past the cap, and ends a page past its bytes", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const big = "x".repeat(1000);
      // Three threads; the first has a reply to a reply, and 4 comments in all.
      const roots = [1, 2, 3].map((i) =>
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          { path: "a.ts", line: i, body: big },
          T0 + i,
        ),
      );
      const first = roots[0];
      if (first === undefined) throw new Error("three roots");
      let parent = first.commentId;
      for (let i = 0; i < 3; i++)
        parent = PullsOps.commentOnLine(
          access,
          agent,
          n,
          { path: "a.ts", line: 1, body: big, inReplyTo: parent },
          T0 + 10 + i,
        ).commentId;
      const all = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 1 << 20);
      // 3500 bytes: the first thread (3 comments shown) fits, the second would pass it.
      const tight = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 3500);
      const rest = PullsSql.selectThreads(
        sql,
        1001,
        n,
        Number(tight.next),
        10,
        3,
        3500,
      );
      // One thread over the budget alone still comes: a page is never empty while threads remain.
      const alone = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 10);
      return {
        all,
        tight,
        rest,
        alone,
        root: PullsSql.selectThreadRoot(sql, parent),
        first: first.commentId,
      };
    });
    expect(out.all.items.map((t) => [t.comments.length, t.more])).toEqual([
      [3, true],
      [1, false],
      [1, false],
    ]);
    expect(out.all.next).toBeNull();
    expect(out.tight.items).toHaveLength(1);
    expect(out.tight.next).toBe(String(out.first));
    // The other two fit the budget together: the last page.
    expect(out.rest.items).toHaveLength(2);
    expect(out.rest.next).toBeNull();
    expect(out.alone.items).toHaveLength(1);
    expect(out.root).toBe(out.first);
  });

  it("resolves a thread, outdates its line on a push, and closes the issue part on merge", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 1,
      );
      PullsOps.commentOnLine(
        access,
        agent,
        n,
        { path: "a.ts", line: 1, body: "Because.", inReplyTo: root.commentId },
        T0 + 2,
      );
      const refused = thrown(() =>
        PullsOps.resolveThread(access, reader, root.commentId, true, T0 + 3),
      ).status;
      PullsOps.resolveThread(access, agent, root.commentId, true, T0 + 3);
      PullsOps.moveHead(
        access,
        agent,
        {
          number: n,
          head: C,
          base: A,
          forced: true,
          pastPaths: false,
          changedPaths: ["a.ts"],
          keepApprovals: false,
          act: agent.act,
        },
        T0 + 4,
      );
      const thread = PullsOps.threads(access, n, 0, 10).items[0];
      PullsOps.recordMerged(access, owner, n, {
        at: T0 + 5,
        by: owner.actor,
        oid: C,
        method: "squash",
      });
      const merged = PullsSql.select(sql, 1001, n);
      return {
        refused,
        thread,
        merged,
        commit: PullsSql.selectCommitPulls(sql, C, 10),
      };
    });
    expect(out.refused).toBe(403);
    expect(out.thread?.comments.length).toBe(2);
    expect(out.thread?.resolved?.by.accountId).toBe(AGENT);
    expect(out.thread?.outdated).toBe(true);
    expect(out.merged?.merged?.method).toBe("squash");
    expect(out.merged?.issue.state).toBe("closed");
    expect(out.merged?.issue.mergedAt).toBe(T0 + 5);
    expect(out.merged?.waitingOn).toEqual({ kind: "nobody", accounts: [] });
    expect(out.commit).toEqual([1]);
  });

  it("ignores the engine's facts for a head that has moved on", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const facts = {
        head: A,
        mergeable: "clean",
        rebaseable: true,
        commits: 1,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
      } as const;
      const stale = PullsOps.recordFacts(access, n, facts);
      const fresh = PullsOps.recordFacts(access, n, {
        ...facts,
        head: B,
        mergeable: "conflicting",
      });
      return {
        stale,
        fresh,
        pull: PullsSql.select(access.context.sql, 1001, n),
      };
    });
    expect(out.stale).toBe(false);
    expect(out.fresh).toBe(true);
    expect(out.pull?.mergeable).toBe("conflicting");
    expect(out.pull?.waitingOn.kind).toBe("author");
  });
});

describe("pulls: every change can be undone", () => {
  it("restores a dismissed review, and a discarded pending review for its author only", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      PullsOps.dismissReview(
        access,
        owner,
        n,
        review.reviewId,
        "Too early.",
        T0 + 2,
      );
      const dismissed = PullsSql.select(
        access.context.sql,
        1001,
        n,
      )?.reviewState;
      PullsOps.restoreVersion(
        access,
        owner,
        { thingId: "review/" + String(review.reviewId), version: 1 },
        T0 + 3,
      );
      const restored = PullsSql.select(
        access.context.sql,
        1001,
        n,
      )?.reviewState;
      const pending = PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "b.ts", line: 2, body: "Note." }] },
        T0 + 4,
      );
      PullsOps.discardPending(access, agent, n, T0 + 5);
      const thing = {
        thingId: "pending/" + String(pending.reviewId),
        version: 1,
      };
      const stranger = thrown(() =>
        PullsOps.restoreVersion(access, owner, thing, T0 + 6),
      ).status;
      PullsOps.restoreVersion(access, agent, thing, T0 + 6);
      return {
        dismissed,
        restored,
        stranger,
        back: PullsOps.pendingReview(access, agent, n),
      };
    });
    expect(out.dismissed).toBe("none");
    expect(out.restored).toBe("approved");
    expect(out.stranger).toBe(403);
    expect(out.back?.comments.map((c) => c.body)).toEqual(["Note."]);
  });
});

describe("pulls: the page read", () => {
  it("puts a submitted review in the timeline and reads it with the window", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      return {
        review,
        author: PullsOps.readPullPage(access, agent, n, {}),
        anonymous: PullsOps.readPullPage(access, null, n, {}).viewer.pull,
        reader: PullsOps.readPullPage(access, reader, n, {}).viewer.pull,
      };
    });
    const events = out.author.timeline.head.flatMap((item) =>
      item.kind === "event" ? [item.event.data] : [],
    );
    expect(events).toContainEqual({
      event: "reviewed",
      reviewId: out.review.reviewId,
      state: "APPROVED",
    });
    expect(out.author.reviews.map((r) => r.reviewId)).toEqual([
      out.review.reviewId,
    ]);
    expect(out.author.pull.reviewState).toBe("approved");
    expect(out.author.pending).toBeNull();
    expect(out.author.viewer.pull.review.allowed).toBe(true);
    expect(out.author.viewer.pull.approve.reason).toBe(
      "You can't approve your own pull request.",
    );
    expect(out.author.viewer.pull.resolve.allowed).toBe(true);
    expect(out.reader.approve.allowed).toBe(true);
    expect(out.reader.dismiss.allowed).toBe(false);
    expect(out.anonymous.review.hint).toBe("Sign in to review.");
  });
});

describe("pulls: linked pull requests on an issue page", () => {
  it("reads a same-repository source with its draft, and a foreign one as ids only", async () => {
    const out = await withCollab((access) => {
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Header" }, mentions: [] },
        T0,
      ).number;
      const pull = open(access, "feature", true).number;
      for (const [repoId, number] of [
        [1001, pull],
        [2002, 7],
      ] as const)
        IssuesSql.insertEvent(
          access.context.sql,
          issue,
          agent.actor,
          {
            event: "cross-referenced",
            sourceRepoId: repoId,
            sourceNumber: number,
          },
          T0 + 2,
        );
      return PullsOps.readIssuePage(
        access,
        null,
        issue,
        {},
      ).timeline.head.flatMap((item) =>
        item.kind === "event" && item.event.source !== null
          ? [item.event.source]
          : [],
      );
    });
    expect(out).toEqual([
      {
        repoId: 1001,
        number: 2,
        title: "Wrap the header",
        isPull: true,
        state: "open",
        draft: true,
        mergedAt: null,
      },
      {
        repoId: 2002,
        number: 7,
        title: null,
        isPull: null,
        state: null,
        draft: null,
        mergedAt: null,
      },
    ]);
  });
});
