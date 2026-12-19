// The pulls aspect's ops and storage over real DO SQL: opening (shared numbers), reviews and the
// decision, stale approvals on a push, pending reviews, threads, waiting-on, merging, and undo.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeAction,
  CodeActions,
  Granted,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import migration0006 from "../migrations/pulls/0006-verdicts.sql";
import migration0007 from "../migrations/pulls/0007-thread-count.sql";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { withHunks } from "../src/pulls/pulls-hunks.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsParse from "../src/pulls/pulls-parse.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as Pulls from "../src/pulls/pulls.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as Path from "../src/merge-queue/merge-queue-path.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as ReplicationSql from "../src/replication/replication-sql.ts";
import { destKey } from "../src/replication/replication.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import * as Rules from "./fixtures/rules.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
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
const D = "d".repeat(40);
/** Rows one listed pull's status may read, its list row included (GET /pulls?status=true). */
const MAX_STATUS_ROWS = 60;

/** A pending comment's new text, naming no one. */
function drafted(body: string): {
  readonly body: string;
  readonly mentions: readonly Repo.AccountId[];
  readonly reach: ReadonlyMap<Repo.AccountId, "now" | "send">;
} {
  return { body, mentions: [], reach: new Map() };
}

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
      PullsOps.recordMerged(
        access,
        owner,
        b,
        {
          at: T0 + 2,
          by: owner.actor,
          oid: B,
          method: "merge",
        },
        null,
      );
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

describe("pulls: a reviewer's subscription", () => {
  it("subscribes whoever is asked for a review, and whoever gives one, as on GitHub", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const reason = (id: number): string | undefined =>
        IssuesSql.selectSubscription(sql, n, id)?.reason;
      const before = { person: reason(PERSON), owner: reason(OWNER) };
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "add" },
        T0 + 1,
      );
      const asked = reason(PERSON);
      // The owner wasn't asked: its review subscribes it.
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "Why two headers?" },
        T0 + 2,
      );
      // One that unsubscribed stays so: being asked again doesn't undo its own act.
      IssuesSql.watchIssue(sql, n, PERSON, false, T0 + 3);
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "remove" },
        T0 + 4,
      );
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "add" },
        T0 + 5,
      );
      return {
        before,
        asked,
        person: IssuesSql.selectSubscription(sql, n, PERSON),
        owner: reason(OWNER),
      };
    });
    expect(out.before).toEqual({ person: undefined, owner: undefined });
    expect(out.asked).toBe("review");
    expect(out.owner).toBe("review");
    expect(out.person).toMatchObject({ subscribed: false, reason: "manual" });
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
  it("refuses a new reviewer's verdict past the reviewers the gate weighs; a comment, or one who has a verdict, still goes", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      // MAX_VERDICTS others' approvals, as rows: the gate weighs them all and no more.
      for (let i = 0; i < PullsSql.MAX_VERDICTS; i++)
        sql.exec(
          "INSERT INTO reviews (review_id, number, author_id, author_relation, state, revision, commit_oid, submitted_at, updated_at, act) " +
            "VALUES (?, ?, ?, 'collaborator', 'APPROVED', 1, ?, ?, ?, 0)",
          500_000 + i,
          n,
          900_000 + i,
          B,
          T0,
          T0,
        );
      const approve = () =>
        PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 1);
      const refused = thrown(approve);
      const comment = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "Looks fine." },
        T0 + 2,
      ).state;
      // One of them changing their mind is still weighed.
      const changed = PullsOps.submitReview(
        access,
        acting(900_000, "write"),
        n,
        { event: "REQUEST_CHANGES", body: "Wait." },
        T0 + 3,
      ).state;
      return { refused: [refused.status, refused.message], comment, changed };
    });
    expect(out.refused).toEqual([
      422,
      "at most 1000 people approve or request changes on one pull request; comment instead",
    ]);
    expect(out.comment).toBe("COMMENTED");
    expect(out.changed).toBe("CHANGES_REQUESTED");
  });

  it("gives each review the revision of the head it was given at, and the synchronize its own", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const move = (head: string, forced: boolean, now: number): void =>
        PullsOps.moveHead(
          access,
          agent,
          {
            number: n,
            head,
            base: A,
            forced,
            pastPaths: false,
            changedPaths: [],
            keepApprovals: false,
            act: agent.act,
          },
          now,
        );
      move(C, false, T0 + 1);
      move(D, true, T0 + 2);
      const at = (commitOid: string, now: number): number | null =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { event: "COMMENT", body: "Seen.", commitOid },
          now,
        ).revision;
      return {
        current: at(D, T0 + 3),
        first: at(B, T0 + 4),
        second: at(C, T0 + 5),
        unknown: at(A, T0 + 6),
        listed: PullsSql.selectReviews(
          access.context.sql,
          1001,
          n,
          0,
          10,
        ).items.map((r) => r.revision),
        timeline: access.context.sql
          .exec<{ event: string }>(
            "SELECT event, json_extract(data, '$.before') AS before, json_extract(data, '$.after') AS after " +
              "FROM issue_events WHERE number = ? AND event LIKE 'head_ref%' ORDER BY event_id",
            n,
          )
          .toArray(),
        feed: access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.synchronized' ORDER BY rowid",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      };
    });
    // "revision N" on a review names the head it saw, read back the same way it was written.
    expect(out.current).toBe(3);
    expect(out.first).toBe(1);
    expect(out.second).toBe(2);
    expect(out.unknown).toBeNull();
    expect(out.listed).toEqual([3, 1, 2, null]);
    // The timeline says each push, and which was forced.
    expect(out.timeline).toEqual([
      { event: "head_ref_pushed", before: B, after: C },
      { event: "head_ref_force_pushed", before: C, after: D },
    ]);
    // The feed's synchronize names the revision each push made, forced or not.
    expect(out.feed).toEqual([
      { before: B, after: C, revision: 2 },
      { event: "head_ref_force_pushed", before: C, after: D, revision: 3 },
    ]);
  });

  it("takes a verdict on the maker's pull request from its agents, each as theirs, keeping whom each counts as, and refuses only the maker's own", async () => {
    const LEAD = 2 ** 40 + 1;
    const lead = { accountId: LEAD, login: "ines/lead" };
    const worker = (id: number, roleFrom: typeof lead | null): Issues.Acting =>
      withAct(acting(id, "write", OWNER), { chain: [LEAD, OWNER], roleFrom });
    const out = await withCollab((access) => {
      const n = PullsOps.openPull(
        access,
        acting(LEAD, "write", OWNER),
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      const approve = (by: Issues.Acting) =>
        PullsOps.submitReview(access, by, n, { event: "APPROVE" }, T0 + 1);
      const allowed = (by: Issues.Acting) =>
        PullsOps.readPullPage(access, by, n, {}).viewer.pull.approve.allowed;
      const unassigned = worker(LEAD + 1, lead);
      const reviewer = worker(LEAD + 2, null);
      const maker = acting(LEAD, "write", OWNER);
      return {
        allowed: [allowed(unassigned), allowed(reviewer), allowed(maker)],
        refused: thrown(() => approve(maker)),
        states: [approve(unassigned).state, approve(reviewer).state],
        kept: PullsSql.selectVerdicts(access.context.sql, n).map((v) => [
          v.authorId,
          v.countsAs,
        ]),
      };
    });
    expect(out.allowed).toEqual([true, true, false]);
    expect(out.refused.status).toBe(422);
    expect(out.refused.message).toBe(
      "you can't approve or request changes on your own pull request",
    );
    expect(out.states).toEqual(["APPROVED", "APPROVED"]);
    // The merge gate decides what counts: the unassigned one's approval counts as ines/lead's.
    expect(out.kept).toEqual([
      [LEAD + 1, lead],
      [LEAD + 2, null],
    ]);
  });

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

describe("pulls: a pending review's draft comments", () => {
  it("reads, edits and deletes a draft by the id it keeps, and the review's body, for its author alone", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      ).reviewId;
      const drafts = PullsOps.draftsOf(access, owner, n, review) ?? [];
      const [first = 0, second = 0] = drafts.map((c) => c.commentId);
      const others = {
        review: PullsOps.draftsOf(access, reader, n, review),
        comment: PullsOps.draft(access, reader, first),
        signedOut: PullsOps.draft(access, null, first),
        edit: thrown(() =>
          PullsOps.editLineComment(access, reader, first, "Mine?", T0 + 2),
        ).status,
        remove: thrown(() =>
          PullsOps.deleteLineComment(access, reader, first, T0 + 2),
        ).status,
        body: thrown(() =>
          PullsOps.editReview(access, reader, n, review, "Mine?", T0 + 2),
        ).status,
      };
      const edited = PullsOps.editLineComment(
        access,
        owner,
        first,
        "Hmm, why?",
        T0 + 2,
      );
      PullsOps.deleteLineComment(access, owner, second, T0 + 3);
      const body = PullsOps.editReview(
        access,
        owner,
        n,
        review,
        "Two things.",
        T0 + 4,
      );
      const sent = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        undefined,
        T0 + 5,
      );
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        0,
        10,
      ).items.map((c) => [c.commentId, c.body]);
      const after = PullsOps.draft(access, owner, first);
      return {
        review,
        drafts,
        first,
        others,
        edited,
        body,
        sent,
        lines,
        after,
      };
    });
    expect(out.drafts.map((c) => [c.path, c.line, c.reviewId])).toEqual([
      ["a.ts", 3, out.review],
      ["b.ts", 7, out.review],
    ]);
    expect(out.others).toEqual({
      review: undefined,
      comment: undefined,
      signedOut: undefined,
      edit: 404,
      remove: 404,
      body: 404,
    });
    expect(out.edited.body).toBe("Hmm, why?");
    expect([out.body.state, out.body.body]).toEqual(["PENDING", "Two things."]);
    expect([out.sent.reviewId, out.sent.body]).toEqual([
      out.review,
      "Two things.",
    ]);
    expect(out.lines).toEqual([[out.first, "Hmm, why?"]]);
    expect(out.after).toBeUndefined();
  });

  it("edits and removes a draft by its id, the author's alone, and submits what's left", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      );
      const ids = (
        PullsOps.pendingReview(access, owner, n)?.comments ?? []
      ).map((c) => c.commentId);
      const [first = 0, second = 0] = ids;
      const stranger = thrown(() =>
        PullsOps.changePendingComment(
          access,
          reader,
          n,
          first,
          drafted("Mine?"),
          T0 + 2,
        ),
      ).status;
      const missing = thrown(() =>
        PullsOps.changePendingComment(
          access,
          owner,
          n,
          999_999,
          drafted("x"),
          T0 + 2,
        ),
      ).status;
      PullsOps.changePendingComment(
        access,
        owner,
        n,
        first,
        drafted("Hmm, why?"),
        T0 + 2,
      );
      const mentioning = thrown(() =>
        PullsOps.changePendingComment(
          access,
          owner,
          n,
          first,
          { body: "@x look", mentions: [AGENT] },
          T0 + 2,
        ),
      ).status;
      PullsOps.changePendingComment(access, owner, n, second, null, T0 + 3);
      const left = PullsOps.pendingReview(access, owner, n)?.comments;
      PullsOps.submitPending(access, owner, n, "COMMENT", "", T0 + 4);
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        0,
        10,
      ).items.map((c) => [c.commentId, c.path, c.body]);
      return { ids, stranger, missing, mentioning, left, lines };
    });
    expect(out.ids).toHaveLength(2);
    expect(out.stranger).toBe(404);
    expect(out.missing).toBe(404);
    // A draft's edit names no one, as adding a draft doesn't: mentions come at submit.
    expect(out.mentioning).toBe(422);
    expect(out.left?.map((c) => [c.commentId, c.path, c.body])).toEqual([
      [out.ids[0], "a.ts", "Hmm, why?"],
    ]);
    expect(out.lines).toEqual([[out.ids[0], "a.ts", "Hmm, why?"]]);
  });
});

describe("pulls: two tabs editing the same text", () => {
  it("refuses a line comment's, a draft's and a review's edit when the text changed since it was read", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const line = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { body: "First", path: "a.ts", line: 1, side: "RIGHT" },
        T0 + 1,
      ).commentId;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "First" },
        T0 + 2,
      ).reviewId;
      const pending = PullsOps.submitReview(
        access,
        owner,
        n,
        { body: "First", comments: [{ path: "a.ts", line: 3, body: "First" }] },
        T0 + 3,
      ).reviewId;
      const draft =
        PullsOps.draftsOf(access, owner, n, pending)?.[0]?.commentId ?? 0;
      const onLine = (id: number) => (body: string, was: string) =>
        PullsOps.editLineComment(access, owner, id, body, T0 + 4, was).body;
      const onReview = (id: number) => (body: string, was: string) =>
        PullsOps.editReview(access, owner, n, id, body, T0 + 4, was).body;
      return [
        onLine(line),
        onLine(draft),
        onReview(review),
        onReview(pending),
      ].map((edit) => [
        edit("Second", "First"),
        thrown(() => edit("Mine", "First")).status,
        edit("Mine", "Second"),
      ]);
    });
    expect(out).toEqual(Array(4).fill(["Second", 409, "Mine"]));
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
      // Threads don't nest: a reply to the reply answers the thread's root.
      const again = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "", line: 1, body: "Why, though?", inReplyTo: reply.commentId },
        T0 + 3,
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
      return { reply, again, elsewhere };
    });
    expect([out.reply.inReplyTo, out.again.inReplyTo]).toEqual([
      out.reply.inReplyTo,
      out.reply.inReplyTo,
    ]);
    expect(out.again.path).toBe("a.ts");
    expect([out.reply.path, out.reply.line, out.reply.side]).toEqual([
      "a.ts",
      1,
      "LEFT",
    ]);
    expect(out.elsewhere).toBe(404);
  });

  it("gives the pull page its newest threads in order, and says older ones are left out", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const read = () => PullsOps.readPullPage(access, owner, n, {}).threads;
      const roots = Array.from(
        { length: Pulls.PAGE_THREADS + 2 },
        (_, i) =>
          PullsOps.commentOnLine(
            access,
            owner,
            n,
            { path: "a.ts", line: i + 1, body: `Line ${String(i + 1)}` },
            T0 + i,
          ).commentId,
      );
      const page = read();
      const { unresolved } = PullsOps.readPullPage(access, owner, n, {});
      const other = open(access, "other").number;
      PullsOps.commentOnLine(
        access,
        owner,
        other,
        { path: "a.ts", line: 1, body: "One" },
        T0,
      );
      return {
        roots,
        ids: page.items.map((t) => t.threadId),
        next: page.next,
        unresolved,
        whole: PullsOps.readPullPage(access, owner, other, {}).threads.next,
      };
    });
    expect(out.ids).toEqual(out.roots.slice(2));
    expect(out.next).not.toBeNull();
    // Counted whether or not the page holds them.
    expect(out.unresolved).toBe(out.roots.length);
    expect(out.whole).toBeNull();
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

  it("reads one review, its comments, one thread and the repository's comments by id", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const m = open(access, "other").number;
      const r = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      );
      const loose = PullsOps.commentOnLine(
        access,
        agent,
        m,
        { path: "c.ts", line: 1, body: "Elsewhere." },
        T0 + 2,
      );
      // The agent's pending review is theirs to read by id, and nobody else's.
      PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "a.ts", line: 4, body: "Draft." }] },
        T0 + 3,
      );
      const pendingId =
        PullsOps.pendingReview(access, agent, n)?.review.reviewId ?? 0;
      const ofReview = PullsSql.selectReviewCommentsOf(
        sql,
        1001,
        n,
        r.reviewId,
        0,
        1,
      );
      const ofReviewRest = PullsSql.selectReviewCommentsOf(
        sql,
        1001,
        n,
        r.reviewId,
        Number(ofReview.next),
        1,
      );
      const firstComment = ofReview.items[0]?.commentId ?? 0;
      return {
        review: PullsOps.review(access, null, n, r.reviewId)?.state,
        wrongPull: PullsOps.review(access, null, m, r.reviewId),
        mine: PullsOps.review(access, agent, n, pendingId)?.state,
        notYours: PullsOps.review(access, reader, n, pendingId),
        signedOut: PullsOps.review(access, null, n, pendingId),
        ofReview: ofReview.items.map((c) => c.body),
        ofReviewRest: [
          ofReviewRest.items.map((c) => c.body),
          ofReviewRest.next,
        ],
        otherPull: PullsSql.selectReviewCommentsOf(
          sql,
          1001,
          m,
          r.reviewId,
          0,
          10,
        ).items.length,
        thread: PullsOps.thread(access, n, firstComment)?.comments.map(
          (c) => c.body,
        ),
        threadElsewhere: PullsOps.thread(access, m, firstComment),
        repo: PullsSql.selectRepoReviewComments(sql, 1001, 0, 10).items.map(
          (c) => [c.pull, c.body],
        ),
        one: PullsSql.selectReviewComment(sql, 1001, loose.commentId)?.body,
        n,
        m,
      };
    });
    expect(out.review).toBe("COMMENTED");
    expect(out.wrongPull).toBeUndefined();
    expect(out.mine).toBe("PENDING");
    expect(out.notYours).toBeUndefined();
    expect(out.signedOut).toBeUndefined();
    expect(out.ofReview).toEqual(["Hmm."]);
    expect(out.ofReviewRest).toEqual([["Typo."], null]);
    expect(out.otherPull).toBe(0);
    expect(out.thread).toEqual(["Hmm."]);
    expect(out.threadElsewhere).toBeUndefined();
    // Every pull's submitted comments, oldest first; a pending review's drafts aren't among them.
    expect(out.repo).toEqual([
      [out.n, "Hmm."],
      [out.n, "Typo."],
      [out.m, "Elsewhere."],
    ]);
    expect(out.one).toBe("Elsewhere.");
  });

  it("leaves a locked pull's threads to those who write here: its author reading only is refused", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 1,
      );
      // The pull's author, now holding only read.
      const author = acting(AGENT, "read", OWNER);
      // Unlocked, its author resolves and reopens it.
      PullsOps.resolveThread(access, author, root.commentId, true, T0 + 2);
      const asResolved = PullsSql.selectReviewComment(
        access.context.sql,
        root.repoId,
        root.commentId,
      )?.threadResolved;
      PullsOps.resolveThread(access, author, root.commentId, false, T0 + 2);
      const asReopened = PullsSql.selectReviewComment(
        access.context.sql,
        root.repoId,
        root.commentId,
      )?.threadResolved;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 3,
      );
      const locked = thrown(() =>
        PullsOps.resolveThread(access, author, root.commentId, true, T0 + 4),
      ).status;
      PullsOps.resolveThread(access, owner, root.commentId, true, T0 + 5);
      // Resolving what's already resolved changes nothing, and says nothing.
      PullsOps.resolveThread(access, owner, root.commentId, true, T0 + 6);
      return {
        asResolved,
        asReopened,
        locked,
        resolved: PullsSql.selectThreadRow(access.context.sql, root.commentId)
          ?.resolvedAt,
        timeline: access.context.sql
          .exec<{ actor: number | null; data: string }>(
            "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND json_extract(data, '$.event') LIKE 'review_thread_%' ORDER BY rowid",
            n,
          )
          .toArray()
          .map((r): [number | null, unknown] => [r.actor, JSON.parse(r.data)]),
        root: root.commentId,
      };
    });
    // Each comment reads whether its thread is resolved.
    expect([out.asResolved, out.asReopened]).toEqual([true, false]);
    // The pull's timeline says each change, by whom, and which thread (githost#18).
    expect(out.timeline).toEqual([
      [AGENT, { event: "review_thread_resolved", threadId: out.root }],
      [AGENT, { event: "review_thread_unresolved", threadId: out.root }],
      [OWNER, { event: "review_thread_resolved", threadId: out.root }],
    ]);
    expect(out.locked).toBe(403);
    expect(out.resolved).toBe(T0 + 5);
  });

  it("takes no line comment on a locked pull from someone who can't write here", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 1,
      );
      const line = { path: "a.ts", line: 1, body: "And another thing" };
      return {
        reader: thrown(() =>
          PullsOps.commentOnLine(access, reader, n, line, T0 + 2),
        ).status,
        writer: PullsOps.commentOnLine(access, agent, n, line, T0 + 3).body,
      };
    });
    expect(out).toEqual({ reader: 403, writer: "And another thing" });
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
      PullsOps.recordMerged(
        access,
        owner,
        n,
        {
          at: T0 + 5,
          by: owner.actor,
          oid: C,
          method: "squash",
        },
        null,
      );
      const merged = PullsSql.select(sql, 1001, n);
      return {
        refused,
        thread,
        merged,
        commit: PullsSql.selectCommitPulls(sql, C, 10),
        feed: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.merged'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
        closed: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.closed'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
        timeline: sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM issue_events WHERE event = 'merged'",
          )
          .one().n,
        order: sql
          .exec<{ event: string }>(
            "SELECT event FROM issue_events WHERE number = ? AND event IN ('merged', 'closed') ORDER BY event_id",
            n,
          )
          .toArray()
          .map((r) => r.event),
      };
    });
    // GitHub's order, merged and then closed; the closing says merged and names the merge's commit
    // in the feed, its one PullRequestEvent for the merge.
    expect(out.order).toEqual(["merged", "closed"]);
    expect(out.closed).toMatchObject([
      { event: "closed", merged: true, commitOid: C },
    ]);
    // The feed says how and into what, with the base as a full ref; the timeline keeps the merge.
    expect(out.feed).toEqual([
      {
        event: "merged",
        commitOid: C,
        method: "squash",
        baseRef: "refs/heads/main",
      },
    ]);
    expect(out.timeline).toBe(1);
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
      const stale = PullsOps.recordFacts(access, n, facts, T0);
      const fresh = PullsOps.recordFacts(
        access,
        n,
        {
          ...facts,
          head: B,
          mergeable: "conflicting",
        },
        T0,
      );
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

describe("pulls: each reviewer's standing review", () => {
  it("keeps each reviewer's latest verdict over later comments, reads a dismissal, and caps with a true count", async () => {
    const other = acting(OTHER, "write");
    const out = await withCollab((access) => {
      const n = open(access).number;
      const approval = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      // A later remark doesn't hide the approval.
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "One more thought." },
        T0 + 2,
      );
      const remark = PullsOps.submitReview(
        access,
        other,
        n,
        { event: "COMMENT", body: "Looking." },
        T0 + 3,
      );
      const first = PullsOps.readPullPage(access, owner, n, {}).verdicts;
      const changes = PullsOps.submitReview(
        access,
        other,
        n,
        { event: "REQUEST_CHANGES", body: "Not yet." },
        T0 + 4,
      );
      PullsOps.dismissReview(
        access,
        owner,
        n,
        approval.reviewId,
        "Stale.",
        T0 + 5,
      );
      const later = PullsOps.readPullPage(access, owner, n, {}).verdicts;
      const capped = PullsSql.selectReviewerVerdicts(
        access.context.sql,
        1001,
        n,
        1,
      );
      const states = (v: Pulls.Verdicts) =>
        v.items.map((r) => [r.reviewId, r.state]);
      return {
        approval: approval.reviewId,
        remark: remark.reviewId,
        changes: changes.reviewId,
        first: states(first),
        firstTotal: first.total,
        later: states(later),
        capped: states(capped),
        cappedTotal: capped.total,
      };
    });
    expect(out.first).toEqual([
      [out.remark, "COMMENTED"],
      [out.approval, "APPROVED"],
    ]);
    expect(out.firstTotal).toBe(2);
    expect(out.later).toEqual([
      [out.changes, "CHANGES_REQUESTED"],
      [out.approval, "DISMISSED"],
    ]);
    expect(out.capped).toEqual([[out.changes, "CHANGES_REQUESTED"]]);
    expect(out.cappedTotal).toBe(2);
  });
});

describe("pulls: a thread's reply count", () => {
  it("counts live replies through adds, deletes and restores, and backfills at migration 7", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const say = (body: string, inReplyTo?: number) =>
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          inReplyTo === undefined
            ? { path: "a.ts", line: 2, body }
            : { path: "", line: 1, body, inReplyTo },
          T0 + 1,
        ).commentId;
      const root = say("Why?");
      const first = say("Because.", root);
      say("Fair.", first);
      const replies = () =>
        PullsSql.selectThreads(access.context.sql, 1001, n, 0, 10, 10, 1 << 20)
          .items[0]?.replies;
      const three = replies();
      PullsOps.deleteLineComment(access, owner, first, T0 + 2);
      const afterDelete = replies();
      // Deleting it again changes nothing.
      PullsSql.markReviewCommentDeleted(
        access.context.sql,
        first,
        T0 + 3,
        OWNER,
      );
      const again = replies();
      PullsOps.restoreVersion(
        access,
        owner,
        { thingId: "review-comment/" + String(first), version: 1 },
        T0 + 4,
      );
      const restored = replies();
      const { sql } = access.context;
      sql.exec("UPDATE review_threads SET live_count = 0");
      sql.exec(
        migration0007.slice(migration0007.indexOf("UPDATE review_threads")),
      );
      return { three, afterDelete, again, restored, backfilled: replies() };
    });
    expect(out.three).toBe(2);
    expect(out.afterDelete).toBe(1);
    expect(out.again).toBe(1);
    expect(out.restored).toBe(2);
    expect(out.backfilled).toBe(2);
  });
});

describe("pulls: verdicts given before migration 6", () => {
  it("backfills each reviewer's standing review from the reviews already there", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const other = acting(OTHER, "write");
      const approval = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "Also." },
        T0 + 2,
      );
      const remark = PullsOps.submitReview(
        access,
        other,
        n,
        { event: "COMMENT", body: "Hm." },
        T0 + 3,
      );
      const { sql } = access.context;
      // As a pull stood before the migration: reviews, and no verdict rows.
      sql.exec("DELETE FROM review_verdicts");
      const backfill = migration0006.slice(
        migration0006.indexOf("INSERT INTO review_verdicts"),
      );
      sql.exec(backfill);
      const v = PullsSql.selectReviewerVerdicts(sql, 1001, n, 10);
      return {
        approval: approval.reviewId,
        remark: remark.reviewId,
        got: v.items.map((r) => [r.reviewId, r.state]),
        total: v.total,
      };
    });
    expect(out.got).toEqual([
      [out.remark, "COMMENTED"],
      [out.approval, "APPROVED"],
    ]);
    expect(out.total).toBe(2);
  });
});

describe("pulls: a line comment on the head it was read at", () => {
  it("refuses a comment read at another head, and a review's comment on another commit", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const onHead = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 2, body: "Here.", commitOid: B },
        T0 + 1,
      );
      const stale = thrown(() =>
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          { path: "a.ts", line: 2, body: "There.", commitOid: C },
          T0 + 2,
        ),
      ).status;
      // A reply sits where its parent does, whatever head it names.
      const reply = PullsOps.commentOnLine(
        access,
        owner,
        n,
        {
          path: "",
          line: 1,
          body: "Agreed.",
          commitOid: C,
          inReplyTo: onHead.commentId,
        },
        T0 + 3,
      );
      const mixed = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          {
            event: "COMMENT",
            comments: [{ path: "a.ts", line: 3, body: "Hm.", commitOid: C }],
          },
          T0 + 4,
        ),
      ).status;
      return {
        onHead: onHead.commitOid,
        stale,
        reply: reply.commitOid,
        mixed,
      };
    });
    expect(out.onHead).toBe(B);
    expect(out.stale).toBe(409);
    expect(out.reply).toBe(B);
    expect(out.mixed).toBe(422);
  });
});

describe("pulls: a line comment's diff hunk", () => {
  /** `access` whose engine answers `hunks` with `answer`, what it was asked kept. */
  function withEngine(
    access: Repo.ContextAccess,
    asked: Engine.Params[],
    answer: () => CodeActions["hunks"]["answer"],
  ): Repo.ContextAccess {
    const { context } = access;
    return {
      ...access,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine: {
            ...noEngine,
            code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
              if (action !== "hunks")
                return Promise.reject(new Error("unexpected: " + action));
              asked.push(params);
              // The engine's JSON for `hunks`, which the caller types.
              return Promise.resolve({
                ok: true,
                value: answer(),
              } as Engine.Answer<T>);
            },
          },
        },
      },
    };
  }
  const line = (over: Partial<Pulls.ReviewCommentCreate> = {}) => ({
    path: "a.ts",
    line: 2,
    body: "Here.",
    ...over,
  });

  it("is the engine's, one call for a review's comments, replies left to their thread", async () => {
    const out = await withCollab(async (plain) => {
      const n = open(plain).number;
      const asked: Engine.Params[] = [];
      const access = withEngine(plain, asked, () => [
        { diffHunk: "@@ -1 +1,2 @@\n a\n+b", position: 2 },
        { diffHunk: "@@ -99 +99 @@\n-c", position: 1 },
      ]);
      const comments = await withHunks(
        access,
        n,
        [line(), line({ inReplyTo: 4 }), line({ line: 99, side: "LEFT" })],
        null,
      );
      return { asked, hunks: comments.map((c) => c.diffHunk) };
    });
    expect(out.asked).toEqual([
      {
        base: A,
        head: B,
        mergeBase: true,
        comments: [
          { path: "a.ts", line: 2, side: "RIGHT" },
          { path: "a.ts", line: 99, side: "LEFT" },
        ],
      },
    ]);
    expect(out.hunks).toEqual([
      "@@ -1 +1,2 @@\n a\n+b",
      undefined,
      "@@ -99 +99 @@\n-c",
    ]);
  });

  it("refuses a line the diff doesn't have, naming it", async () => {
    const refused = await withCollab((plain) => {
      const n = open(plain).number;
      const access = withEngine(plain, [], () => [
        { diffHunk: "@@", position: 1 },
        null,
      ]);
      return withHunks(
        access,
        n,
        [line(), line({ path: "b.ts", line: 99, side: "LEFT" })],
        null,
      ).then(
        () => null,
        (e: unknown) =>
          e instanceof HttpError ? [e.status, e.message] : [String(e)],
      );
    });
    expect(refused).toEqual([
      422,
      "b.ts line 99 of the old side isn't in this pull request's diff: comment on a line the diff shows",
    ]);
  });

  it("is left out when the engine fails or the head moves meanwhile, and the comment still stands", async () => {
    const out = await withCollab(async (plain) => {
      const n = open(plain).number;
      const hunk = [{ diffHunk: "@@", position: 1 }];
      const failed = await withHunks(
        withEngine(plain, [], () => {
          throw new Error("engine down");
        }),
        n,
        [line()],
        null,
      );
      const moved = await withHunks(
        withEngine(plain, [], () => {
          plain.context.sql.exec(
            "UPDATE pulls SET head_oid = ? WHERE number = ?",
            C,
            n,
          );
          return hunk;
        }),
        n,
        [line()],
        null,
      );
      // On a commit it names, the head's move changes nothing.
      const named = await withHunks(
        withEngine(plain, [], () => hunk),
        n,
        [line()],
        B,
      );
      return [failed, moved, named].map((cs) => cs.map((c) => c.diffHunk));
    });
    expect(out).toEqual([[undefined], [undefined], ["@@"]]);
  });
});

describe("pulls: a pull's sessions", () => {
  it("reads only the newest sessions, oldest of them first, however many rows there are", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const { sql } = access.context;
      for (let i = 0; i < 25; i++)
        sql
          .exec(
            "INSERT INTO pull_sessions (number, session_id, agent_id, attached_at) VALUES (?, ?, ?, ?) RETURNING number",
            n,
            "s" + String(i).padStart(2, "0"),
            AGENT,
            T0 + i,
          )
          .toArray();
      return PullsSql.selectSessions(sql, n).map((x) => x.sessionId);
    });
    expect(out).toHaveLength(20);
    expect(out[0]).toBe("s05");
    expect(out[19]).toBe("s24");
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

describe("pulls: what a closed, merged or draft pull keeps", () => {
  it("keeps a closed pull's base and draft, takes a new base only as a branch here at its tip, and never reopens a merged pull", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/dev', ?)", C);
      const n = open(access).number;
      const edit = (patch: Pulls.Patch) =>
        thrown(() =>
          PullsOps.editPull(
            access,
            owner,
            { number: n, patch, mentions: [] },
            T0 + 1,
          ),
        );
      const branch = (ref: string, repoId = 1001) => ({ ref, oid: D, repoId });
      const absent = edit({ base: branch("nope") }).status;
      const foreign = edit({ base: branch("dev", 999) }).status;
      // A base given at a stale oid is read at its tip, as main read it.
      const moved = PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { base: branch("dev") }, mentions: [] },
        T0 + 2,
      ).base;
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 3,
      );
      const closedBase = edit({ base: branch("main") }).status;
      const closedDraft = edit({ draft: true }).status;
      // Reopened through its issue part, then merged: never reopened again, by either route.
      IssuesOps.editIssue(
        access,
        owner,
        { number: n, patch: { state: "open" }, mentions: [] },
        T0 + 4,
      );
      PullsOps.recordMerged(
        access,
        owner,
        n,
        {
          at: T0 + 5,
          by: owner.actor,
          oid: C,
          method: "squash",
        },
        null,
      );
      const reopened = thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 6,
        ),
      );
      return {
        absent,
        foreign,
        moved,
        closedBase,
        closedDraft,
        reopened: [reopened.status, reopened.message],
        state: IssuesSql.selectRow(sql, n)?.state,
      };
    });
    expect(out).toEqual({
      absent: 422,
      foreign: 422,
      moved: { ref: "dev", oid: C, repoId: 1001 },
      closedBase: 422,
      closedDraft: 422,
      reopened: [422, "a merged pull request cannot be reopened"],
      state: "closed",
    });
  });

  it("never reopens a pull whose commits a removal let go of, and keeps none of them as roots", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      const n = open(access).number;
      const roots = (): string[] =>
        PullsSql.ROOTS.flatMap((q) =>
          sql
            .exec<{ oid: string }>(`SELECT oid FROM (${q})`)
            .toArray()
            .map((r) => r.oid),
        );
      const open1 = PullsSql.letGo(sql, n, T0 + 1);
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      const before = roots().length;
      const letGo = PullsSql.letGo(sql, n, T0 + 3);
      const reopened = thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 4,
        ),
      );
      return {
        open1,
        before,
        letGo,
        after: roots(),
        reopened: [reopened.status, reopened.message],
        state: IssuesSql.selectRow(sql, n)?.state,
      };
    });
    expect(out).toEqual({
      open1: null,
      before: 2,
      letGo: 0,
      after: [],
      reopened: [
        422,
        "this pull request's commits were removed for good: it cannot be reopened",
      ],
      state: "closed",
    });
  });

  it("takes a new base only where the pull could have been opened, and the one it has as no change", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const pull = open(access);
      const n = pull.number;
      for (const [name, oid] of [
        ["main", A],
        ["dev", C],
        [pull.head.ref, pull.head.oid],
        ["same", pull.head.oid],
      ] as const)
        sql.exec(
          "INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)",
          "refs/heads/" + name,
          oid,
        );
      const rebase = (number: number, ref: string, title?: string) =>
        PullsOps.editPull(
          access,
          owner,
          {
            number,
            patch: { title, base: { ref, repoId: 1001 } },
            mentions: [],
          },
          T0 + 1,
        );
      const refused = (number: number, ref: string) => {
        const e = thrown(() => rebase(number, ref, "Not kept"));
        return [e.status, e.message];
      };
      const own = refused(n, pull.head.ref);
      const none = refused(n, "same");
      const onDev = rebase(n, "dev").base;
      // A second pull from the same head, into main, can't move onto the first's base.
      const second = open(access).number;
      const taken = refused(second, "dev");
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      const closed = rebase(n, "dev", "Renamed");
      return {
        own,
        none,
        onDev,
        taken,
        closed: [closed.issue.title, closed.issue.state, closed.base.ref],
        kept: IssuesSql.selectRow(sql, second)?.title !== "Not kept",
      };
    });
    expect(out).toEqual({
      own: [422, "head and base are the same branch"],
      none: [422, "no commits between same and the pull request's head"],
      onDev: { ref: "dev", oid: C, repoId: 1001 },
      taken: [422, expect.stringContaining("a pull request already exists")],
      closed: ["Renamed", "closed", "dev"],
      kept: true,
    });
  });

  it("keeps an author's open proposals into one base apart by topic, and leaves a pull no edit changed untouched", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/dev', ?)", C);
      const propose = (base: string, topic: string) =>
        PullsOps.openProposal(
          access,
          agent,
          { base, topic, head: B, title: "Proposed", body: "" },
          T0,
        );
      const rebase = (number: number, ref: string, at: number) =>
        PullsOps.editPull(
          access,
          owner,
          { number, patch: { base: { ref, repoId: 1001 } }, mentions: [] },
          at,
        );
      const first = propose("main", "");
      const second = propose("dev", "");
      const other = propose("dev", "other");
      const refused = thrown(() => rebase(second, "main", T0 + 1));
      const same = rebase(second, "dev", T0 + 2);
      const moved = rebase(other, "main", T0 + 3);
      return {
        refused: [refused.status, refused.message],
        first,
        same: [same.base.ref, same.issue.updatedAt],
        moved: [moved.base.ref, moved.issue.updatedAt],
      };
    });
    expect(out).toEqual({
      refused: [
        422,
        `#${String(out.first)} is already its author's open proposal into main`,
      ],
      first: out.first,
      same: ["dev", T0],
      moved: ["main", T0 + 3],
    });
  });

  it("reopens through the issue route only under MAX_TRACKING open pulls on its head branch", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      for (let i = 0; i < Pulls.MAX_TRACKING; i++)
        PullsOps.openPull(
          access,
          agent,
          {
            create: {
              title: "Also " + String(i),
              head: { ref: "feature", oid: B, repoId: 1001 },
              base: { ref: "b" + String(i), oid: A, repoId: 1001 },
            },
            mentions: [],
          },
          T0 + 2,
        );
      return thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 3,
        ),
      ).message;
    });
    expect(out).toBe("a branch heads at most 100 open pull requests");
  });

  it("keeps the act that opened it: the account, what its chain and role were, and its credential", async () => {
    const credential = {
      kind: "token" as const,
      id: "t-agent",
      scopes: { contents: "write" as const, pull_requests: "write" as const },
      refs: [["agent/*"]],
      paths: [{ source: "this token", paths: ["docs/"] }],
    };
    const acts = await withCollab((access) => {
      const byAgent = PullsOps.openPull(
        access,
        withAct(acting(AGENT, "write", OWNER), {
          login: "octo/helper",
          credential,
        }),
        {
          create: {
            title: "Wrap the header",
            head: { ref: "wrap", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      const { sql } = access.context;
      return [byAgent, open(access).number].map((n) =>
        ActsSql.select(sql, PullsSql.selectAct(sql, n)),
      );
    });
    expect(acts[0]).toMatchObject({
      accountId: AGENT,
      ownerId: OWNER,
      login: "octo/helper",
      chain: [OWNER],
      role: "write",
      credential,
    });
    expect(acts[1]).toMatchObject({ accountId: AGENT, chain: [OWNER] });
  });

  it("turns auto-merge off when the pull becomes a draft, queued or not", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      MergeSql.putAutoMerge(
        access.context.sql,
        n,
        {
          method: "squash",
          commitTitle: null,
          commitMessage: null,
          enabledBy: { accountId: OWNER, ownerId: null },
        },
        owner.act,
        T0,
      );
      MergeQueueOps.pullEdited(
        access,
        Path.domainPath,
        n,
        { draft: true },
        "main",
        T0 + 1,
      );
      return MergeSql.selectAutoMerge(access.context.sql, n);
    });
    expect(out).toBeNull();
  });
});

describe("pulls: verdicts from the author's side", () => {
  it("records an approval or a change request from an agent acting for the author as theirs, submitted or pending, and refuses only the author's own", async () => {
    const out = await withCollab((access) => {
      const n = PullsOps.openPull(
        access,
        owner,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      // Delegated down the author's chain, though owned by someone else.
      const delegated = withAct(acting(OTHER, "write", PERSON), {
        chain: [OWNER],
      });
      const owned = PullsOps.submitReview(
        access,
        agent,
        n,
        { event: "APPROVE" },
        T0 + 1,
      ).state;
      const chained = PullsOps.submitReview(
        access,
        delegated,
        n,
        { event: "REQUEST_CHANGES", body: "Not yet." },
        T0 + 2,
      ).state;
      // A pending review, then its submission as a verdict.
      PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "b.ts", line: 2, body: "Note." }] },
        T0 + 3,
      );
      const pending = PullsOps.submitPending(
        access,
        agent,
        n,
        "APPROVE",
        undefined,
        T0 + 4,
      ).state;
      const own = thrown(() =>
        PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 5),
      );
      return {
        owned,
        chained,
        pending,
        own: own.status,
        reviewers: PullsSql.selectVerdicts(access.context.sql, n)
          .map((v) => v.authorId)
          .sort((a, b) => a - b),
        page: [agent, owner].map(
          (who) =>
            PullsOps.readPullPage(access, who, n, {}).viewer.pull.approve
              .allowed,
        ),
      };
    });
    expect(out).toEqual({
      owned: "APPROVED",
      chained: "CHANGES_REQUESTED",
      pending: "APPROVED",
      own: 422,
      reviewers: [OTHER, agent.actor.accountId].sort((a, b) => a - b),
      page: [true, false],
    });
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
    // A verdict is pulls:review's, which asks write: a reader may comment, not approve.
    expect(out.reader.review.allowed).toBe(true);
    expect(out.reader.approve.allowed).toBe(false);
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
        closedAt: null,
        sentence: null,
      },
      {
        repoId: 2002,
        number: 7,
        title: null,
        isPull: null,
        state: null,
        draft: null,
        mergedAt: null,
        closedAt: null,
        sentence: null,
      },
    ]);
  });
});

describe("pulls: who's asked to look now, on reviews and line comments", () => {
  it("asks a line comment's and a review's mentioned to look now as a comment does, and a pending review's at submit", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const line = { path: "a.ts", body: "@a look", line: 3 };
      const byWriter = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { ...line, mentions: [21, 22] },
        T0 + 1,
      );
      const byReader = PullsOps.commentOnLine(
        access,
        reader,
        n,
        { ...line, mentions: [21, 22] },
        T0 + 2,
      );
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a see",
          mentions: [21],
        },
        T0 + 3,
      );
      PullsOps.submitReview(
        access,
        owner,
        n,
        { body: "draft", comments: [line] },
        T0 + 4,
      );
      const pending = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        undefined,
        T0 + 5,
        { mentions: [22] },
      );
      const payloads = (type: string) =>
        sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = ? ORDER BY seq",
            type,
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { reach?: unknown }).reach);
      const excerpts = (type: string) =>
        sql
          .exec<{ payload: string }>(
            "SELECT json_extract(event, '$.payload') AS payload FROM replication_out " +
              "WHERE json_extract(event, '$.kind') = ? ORDER BY seq",
            type,
          )
          .toArray()
          .map(
            (r) =>
              (JSON.parse(r.payload) as { excerpt?: { truncated: boolean } })
                .excerpt?.truncated,
          );
      return {
        commentExcerpts: excerpts("pulls.review_comment_created"),
        reviewExcerpts: excerpts("pulls.review_submitted"),
        writer: byWriter.reach,
        reader: byReader.reach,
        review: review.reach,
        pending: pending.reach,
        reread: PullsSql.selectReviewComment(sql, 1001, byWriter.commentId)
          ?.reach,
        comments: payloads("pulls.review_comment_created"),
        reviews: payloads("pulls.review_submitted"),
      };
    });
    expect(out.writer).toEqual([
      { accountId: 21, act: "now" },
      { accountId: 22, act: "now" },
    ]);
    expect(out.reader).toEqual(out.writer);
    expect(out.review).toEqual([{ accountId: 21, act: "now" }]);
    expect(out.pending).toEqual([{ accountId: 22, act: "now" }]);
    expect(out.reread).toEqual(out.writer);
    expect(out.comments).toEqual([
      { "21": "now", "22": "now" },
      { "21": "now", "22": "now" },
      // The pending review's draft comment: its mentions are told with the review, at submit.
      undefined,
    ]);
    expect(out.reviews).toEqual([{ "21": "now" }, { "22": "now" }]);
    // Every review comment and review carries an excerpt for the feed, none of them cut here.
    expect(out.commentExcerpts).toEqual([false, false, false]);
    expect(out.reviewExcerpts).toEqual([false, false]);
  });

  it("reads mentions off the wire, the first fifty once each", () => {
    const many = [21, 21, ...Array.from({ length: 60 }, (_, i) => 100 + i)];
    const line = PullsParse.parseLineComment({
      path: "a.ts",
      body: "@a look",
      line: 3,
      mentions: many,
    });
    const submit = PullsParse.parseSubmit({ event: "COMMENT", mentions: [21] });
    const review = PullsParse.parseReview({
      event: "COMMENT",
      body: "see",
      mentions: [22],
      comments: [{ path: "a.ts", body: "x", line: 1, mentions: [23] }],
    });
    expect(line.mentions).toEqual([21, ...many.slice(2, 51)]);
    expect(submit.mentions).toEqual([21]);
    expect(review.mentions).toEqual([22]);
    expect(review.comments?.[0]?.mentions).toEqual([23]);
  });

  it("tells each account a review mentions once, records them as mentioned, and refuses them on a draft", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const line = { path: "a.ts", body: "@a", line: 3, mentions: [21, 22] };
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a @c",
          mentions: [21, 23],
          comments: [line, { ...line, mentions: [21, 24] }],
        },
        T0 + 1,
      );
      const draft = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { body: "draft", comments: [line] },
          T0 + 2,
        ),
      ).status;
      const events = sql
        .exec<{ type: string; mentions: string | null }>(
          "SELECT type, mentions FROM repo_events WHERE type IN ('pulls.review_comment_created', 'pulls.review_submitted') ORDER BY seq",
        )
        .toArray()
        .map((r) => [
          r.type,
          r.mentions === null ? [] : (JSON.parse(r.mentions) as number[]),
        ]);
      const mentioned = sql
        .exec<{ account_id: number }>(
          "SELECT account_id FROM issue_mentions WHERE number = ? ORDER BY account_id",
          n,
        )
        .toArray()
        .map((r) => r.account_id);
      return { draft, events, mentioned };
    });
    expect(out.events).toEqual([
      ["pulls.review_comment_created", [21, 22]],
      ["pulls.review_comment_created", [24]],
      ["pulls.review_submitted", [23]],
    ]);
    expect(out.mentioned).toEqual([21, 22, 23, 24]);
    expect(out.draft).toBe(422);
  });

  it("tells at most fifty accounts a review, and asks the first five mentioned in each text to look now", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const ids = (from: number) =>
        Array.from({ length: 30 }, (_, i) => 100 + from + i);
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a",
          mentions: [21],
          comments: [
            { path: "a.ts", body: "@a", line: 1, mentions: [21, ...ids(0)] },
            { path: "a.ts", body: "x", line: 2, mentions: ids(30) },
          ],
        },
        T0 + 1,
      );
      const rows = sql
        .exec<{ type: string; mentions: string | null; payload: string }>(
          "SELECT type, mentions, payload FROM repo_events WHERE type IN ('pulls.review_comment_created', 'pulls.review_submitted') ORDER BY seq",
        )
        .toArray();
      const told = rows.flatMap((r) =>
        r.mentions === null ? [] : (JSON.parse(r.mentions) as number[]),
      );
      const firstReach = (
        JSON.parse(rows[0]?.payload ?? "{}") as {
          reach?: Record<string, string>;
        }
      ).reach;
      // A pending review refuses mentions on its summary, and on a draft added to it.
      const summary = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { body: "@a", mentions: [21] },
          T0 + 2,
        ),
      ).status;
      PullsOps.submitReview(access, owner, n, { body: "draft" }, T0 + 3);
      const added = thrown(() =>
        PullsOps.addPendingComment(
          access,
          owner,
          n,
          { path: "a.ts", body: "@a", line: 4, mentions: [21] },
          T0 + 4,
        ),
      ).status;
      return { told, firstReach, summary, added };
    });
    expect(new Set(out.told).size).toBe(50);
    expect(out.told).toHaveLength(50);
    // The first comment's first five, asked to look now.
    expect(out.firstReach).toEqual({
      "21": "now",
      "100": "now",
      "101": "now",
      "102": "now",
      "103": "now",
    });
    expect(out.summary).toBe(422);
    expect(out.added).toBe(422);
  });
});

describe("pulls: a pending review's comments added together", () => {
  it("adds them all in one write, or none when one is refused or they'd pass the review's limit", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const count = (): number =>
        PullsOps.pendingReview(access, owner, n)?.comments.length ?? -1;
      PullsOps.submitReview(access, owner, n, { body: "draft" }, T0);
      PullsOps.addPendingComments(
        access,
        owner,
        n,
        [
          { path: "a.ts", body: "one", line: 1 },
          { path: "a.ts", body: "two", line: 2 },
        ],
        undefined,
        T0 + 1,
      );
      const two = count();
      // The second carries a mention, which waits for the submission: neither is added.
      const mixed = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          [
            { path: "a.ts", body: "three", line: 3 },
            { path: "a.ts", body: "@a", line: 4, mentions: [21] },
          ],
          undefined,
          T0 + 2,
        ),
      ).status;
      const afterMixed = count();
      const many = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          Array.from({ length: 99 }, (_, i) => ({
            path: "a.ts",
            body: "n" + String(i),
            line: 1,
          })),
          undefined,
          T0 + 3,
        ),
      ).status;
      // Another review's id: refused, nothing added.
      const other = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          [{ path: "a.ts", body: "four", line: 1 }],
          987_654,
          T0 + 4,
        ),
      ).status;
      return { two, mixed, afterMixed, many, other, after: count() };
    });
    expect(out).toEqual({
      two: 2,
      mixed: 422,
      afterMixed: 2,
      many: 422,
      other: 404,
      after: 2,
    });
  });
});

describe("pulls: whose move it is, as the Tenant hears it", () => {
  it("sends the review entry again when a comment hands the turn to the author", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const repo = RepoSql.select(sql);
      if (repo === undefined) throw new Error("no repository row");
      const dest = destKey({
        kind: "tenant",
        id: repo.tenantId,
        epoch: repo.generation,
      });
      // The last review entry's waiting-on kind, as the Tenant would ingest it.
      const field = (v: unknown, k: string): unknown =>
        typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
      const lastKind = (): unknown => {
        const last = ReplicationSql.selectPending(sql, dest, 0, (v) => v)
          .filter((v) => field(v, "type") === "review/upsert")
          .at(-1);
        return field(
          field(field(field(last, "entry"), "pull"), "waitingOn"),
          "kind",
        );
      };
      const before = lastKind();
      // As issues-http's comment route: the comment (its event translated then), then the refresh.
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Which other dialects?", mentions: [] },
        PullsOps.turnAt(access, n, T0 + 5),
      );
      PullsOps.refreshWaiting(access, n);
      return { before, after: lastKind() };
    });
    expect(out.before).toBe("reviewers");
    expect(out.after).toBe("author");
  });
});

describe("pulls: a list by number, with each pull's status", () => {
  /** `sql`, its cursors kept, so the rows they read can be summed. */
  const counted = (
    sql: SqlStorage,
  ): { sql: SqlStorage; rows: () => number } => {
    const cursors: { readonly rowsRead: number }[] = [];
    return {
      sql: new Proxy(sql, {
        get(target, key) {
          if (key !== "exec")
            return Reflect.get(target, key, target) as unknown;
          return (query: string, ...values: unknown[]) => {
            const cursor = target.exec(query, ...values);
            cursors.push(cursor);
            return cursor;
          };
        },
      }),
      rows: () => cursors.reduce((n, c) => n + c.rowsRead, 0),
    };
  };
  const statusOf = (access: Repo.ContextAccess, numbers: readonly number[]) => {
    const meter = counted(access.context.sql);
    const on = {
      ...access,
      context: { ...access.context, sql: meter.sql },
    };
    const page = PullsSql.list(
      meter.sql,
      1001,
      { numbers, state: "all", status: true },
      30,
    );
    const status = MergeOps.listedStatus(on, page.items, true);
    return { page, status, rows: meter.rows() };
  };

  it("answers those pulls alone, and reads the same rows whatever else is there", async () => {
    const out = await withCollab((access) => {
      const first = open(access, "one");
      const second = open(access, "two", true);
      const before = statusOf(access, [first.number, second.number]);
      for (let i = 0; i < 40; i++) open(access, "more-" + String(i));
      const after = statusOf(access, [first.number, second.number]);
      return { first, second, before, after };
    });
    expect(out.after.page.items.map((p) => p.number)).toEqual([
      out.second.number,
      out.first.number,
    ]);
    expect(out.after.page.counts).toEqual({ open: 2, closed: 0 });
    expect(
      out.after.status.map((s) => [s.mergeableState, s.decision, s.rule]),
    ).toEqual([
      ["draft", null, null],
      ["unknown", null, null],
    ]);
    expect(out.after.status[0]).toMatchObject({
      autoMerge: null,
      rollup: { checkRunsTotal: 0, statusesTotal: 0, checks: [], next: null },
      verdicts: { items: [], total: 0 },
    });
    expect(out.after.rows).toBe(out.before.rows);
    // About what one pull costs, twice: the budget beside the read it holds.
    expect(out.after.rows).toBeLessThanOrEqual(MAX_STATUS_ROWS * 2);
  });

  it("says what the reviews come to where the base's rule requires one", async () => {
    const out = await withCollab((access) => {
      const pull = open(access);
      Rules.put(access.context.sql, "main", Protection.MIGRATED, OWNER, T0);
      const before = MergeOps.standing(access, pull.number);
      PullsOps.submitReview(
        access,
        acting(OTHER, "write"),
        pull.number,
        { event: "APPROVE" },
        T0 + 1,
      );
      return { before, after: MergeOps.standing(access, pull.number) };
    });
    expect(out.before).toMatchObject({
      decision: "review_required",
      rule: { strict: false, approvals: 1 },
    });
    expect(out.after.decision).toBe("approved");
  });
});
