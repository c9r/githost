import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseNodeId } from "../src/ids.ts";
import type { IssueFacts, ReactionCountsFacts } from "../src/issues.ts";
import {
  pullShape,
  reviewCommentShape,
  reviewShape,
  threadShape,
  type ForkNaming,
  type PullFacts,
  type PullShaping,
  type ReviewCommentFacts,
  type ReviewFacts,
} from "../src/pulls.ts";
import type { Account } from "../src/users.ts";

// apps/repo/test/fixtures/repo-values.ts, as literals (the package can't import apps/).
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER = { accountId: 11, ownerId: null };
const AGENT = { accountId: 44, ownerId: 11 };
const CONTRIBUTOR = { accountId: 22, ownerId: null };
const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);
const OID_M = "c".repeat(40);
const none: ReactionCountsFacts = {
  total: 0,
  counts: {
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
  },
};
const pullIssue = (
  number: number,
  state: "open" | "closed",
  author: { accountId: number; ownerId: number | null },
): IssueFacts => ({
  number,
  title: "Wrap the header",
  body: "Steps: open on a phone.",
  author,
  isPull: true,
  state,
  stateReason: null,
  locked: false,
  labels: [],
  assignees: [],
  milestone: null,
  comments: 0,
  reactions: { total: 1, counts: { ...none.counts, "+1": 1 } },
  createdAt: T0,
  updatedAt: T0 + 500,
  closedAt: state === "closed" ? T0 + 3000 : null,
  closedBy: state === "closed" ? OWNER : null,
  parent: null,
  subIssues: { total: 0, completed: 0 },
  type: null,
});
const draftPull: PullFacts = {
  number: 2,
  head: { ref: "wrap-header", oid: OID_B, repoId: 1001, goneAt: null },
  base: { ref: "main", oid: OID_A, repoId: 1001 },
  draft: true,
  issue: pullIssue(2, "open", AGENT),
  merged: null,
  mergeable: "clean",
  reviewState: "none",
  waitingOn: { kind: "author", accounts: [44] },
  requestedReviewers: [],
  autoMerge: null,
  authorRelation: "owner",
  commits: 1,
  additions: 5,
  deletions: 1,
  changedFiles: 2,
  reviewComments: 0,
  queue: null,
  queueEntry: null,
  queueRequired: false,
  sessions: [{ sessionId: "s-1", agentId: 44, attachedAt: T0 }],
  sessionsTotal: 1,
};
const mergedPull: PullFacts = {
  ...draftPull,
  number: 3,
  draft: false,
  issue: pullIssue(3, "closed", AGENT),
  merged: { at: T0 + 3000, by: OWNER, oid: OID_M, method: "squash" },
  reviewState: "approved",
  waitingOn: { kind: "nobody", accounts: [] },
  sessions: null,
  sessionsTotal: null,
};
/** A pull from a fork whose repository was deleted under it: head.goneAt set, still open. */
const deletedHeadPull: PullFacts = {
  ...draftPull,
  number: 4,
  draft: false,
  head: { ref: "patch-1", oid: OID_B, repoId: 1002, goneAt: T0 + 4000 },
  issue: pullIssue(4, "open", CONTRIBUTOR),
  mergeable: "unknown",
  reviewState: "changes_requested",
  waitingOn: { kind: "author", accounts: [22] },
  authorRelation: "first-time",
  sessions: null,
  sessionsTotal: null,
};
const review: ReviewFacts = {
  reviewId: 1,
  pull: 4,
  author: OWNER,
  state: "CHANGES_REQUESTED",
  body: "Please add a test.",
  commitOid: OID_B,
  submittedAt: T0 + 3500,
};
const reviewComment: ReviewCommentFacts = {
  commentId: 5,
  pull: 4,
  reviewId: 1,
  author: OWNER,
  body: "This needs a test.",
  path: "src/header.css",
  line: 12,
  side: "RIGHT",
  startLine: null,
  startSide: null,
  commitOid: OID_B,
  originalCommitOid: OID_B,
  originalLine: 12,
  originalStartLine: null,
  diffHunk: "@@ -10,3 +10,4 @@",
  inReplyTo: null,
  reactions: none,
  createdAt: T0 + 3400,
  updatedAt: null,
};

const ORIGIN = "https://githost.test";
const ACCOUNTS = new Map<number, Account>([
  [11, { id: 11, login: "acme", type: "User" }],
  [22, { id: 22, login: "pat", type: "User" }],
  [44, { id: 44, login: "acme/fixer", type: "Bot" }],
]);
const FORK: ForkNaming = { id: 1002, owner: "pat", name: "web", ownerId: 22 };
const people = (id: number): Account => {
  const a = ACCOUNTS.get(id);
  if (a === undefined) throw new Error(`no account ${id}`);
  return a;
};
const s: PullShaping = {
  origin: ORIGIN,
  repo: { id: 1001, owner: "acme", name: "web" },
  private: false,
  people,
  forks: (id) => (id === FORK.id ? FORK : undefined),
};
const API = "https://githost.test/api/v3/repos/acme/web";
const PAGE = "https://githost.test/acme/web";

void describe("pull requests", () => {
  void it("shapes the draft pull: URLs, node id, head and base in this repository", () => {
    const j = pullShape(s, draftPull);
    assert.equal(j.id, 2);
    assert.equal(j.url, `${API}/pulls/2`);
    assert.equal(j.html_url, `${PAGE}/pull/2`);
    assert.equal(j.diff_url, `${PAGE}/pull/2.diff`);
    assert.equal(j.issue_url, `${API}/issues/2`);
    assert.equal(j.commits_url, `${API}/pulls/2/commits`);
    assert.equal(j.review_comments_url, `${API}/pulls/2/comments`);
    assert.equal(j.comments_url, `${API}/issues/2/comments`);
    assert.deepEqual(parseNodeId(j.node_id), {
      type: "PullRequest",
      repoId: 1001,
      owner: "acme",
      name: "web",
      key: "2",
    });
    assert.equal(j.state, "open");
    assert.equal(j.draft, true);
    assert.equal(j.merged, false);
    assert.equal(j.merged_at, null);
    assert.equal(j.merged_by, null);
    assert.equal(j.merge_commit_sha, null);
    assert.equal(j.mergeable, true);
    assert.equal(j.mergeable_state, "draft");
    assert.equal(j.author_association, "OWNER");
    assert.equal(j.created_at, "2026-12-14T12:00:00Z");
    assert.equal(j.closed_at, null);
    assert.equal(j.user.login, "acme/fixer");
    assert.deepEqual(j.user.agent_owner, { login: "acme", type: "User" });
    assert.deepEqual(j.head, {
      label: "wrap-header",
      ref: "wrap-header",
      sha: OID_B,
      user: j.user,
      repo: {
        name: "web",
        full_name: "acme/web",
        url: API,
        html_url: PAGE,
        private: false,
        fork: false,
      },
    });
    assert.equal(j.base.ref, "main");
    assert.equal(j.base.sha, OID_A);
    assert.equal(j.base.repo.full_name, "acme/web");
    assert.deepEqual(j.waiting_on, { kind: "author", logins: ["acme/fixer"] });
    assert.deepEqual(j.provenance, {
      sessions: [
        {
          id: "s-1",
          pushed_by: { login: "acme/fixer", id: 44 },
          attached_at: "2026-12-14T12:00:00Z",
        },
      ],
      total: 1,
      truncated: false,
    });
    assert.equal(j.commits, 1);
    assert.deepEqual([j.additions, j.deletions, j.changed_files], [5, 1, 2]);
    assert.equal(j.labels.length, 0);
    assert.equal(j.milestone, null);
    assert.equal(j.assignee, null);
    assert.deepEqual(j.requested_reviewers, []);
    assert.equal(j.auto_merge, null);
    assert.equal(j.merge_queue_entry, null);
  });

  void it("shapes the merged pull: merged_at, merged_by, the merge commit", () => {
    const j = pullShape(s, mergedPull);
    assert.equal(j.state, "closed");
    assert.equal(j.merged, true);
    assert.equal(j.merged_at, "2026-12-14T12:00:03Z");
    assert.equal(j.closed_at, "2026-12-14T12:00:03Z");
    assert.equal(j.merge_commit_sha, OID_M);
    assert.equal(j.merge_method, "squash");
    assert.equal(j.merged_by?.login, "acme");
    assert.equal(j.mergeable, null);
    assert.equal(j.mergeable_state, "unknown");
    assert.equal(j.review_state, "merged");
    assert.equal("provenance" in j, false);
  });

  void it("shows a deleted head fork's repo as null, its owner still named", () => {
    const j = pullShape(s, deletedHeadPull);
    assert.deepEqual(j.head, {
      label: "pat:patch-1",
      ref: "patch-1",
      sha: OID_B,
      user: j.user,
      repo: null,
    });
    assert.equal(j.user.login, "pat");
    assert.equal(j.author_association, "FIRST_TIME_CONTRIBUTOR");
    assert.equal(j.mergeable, null);
    assert.equal(j.mergeable_state, "unknown");
    // One the directory no longer names keeps its ref and sha.
    const gone = pullShape({ ...s, forks: () => undefined }, deletedHeadPull);
    assert.deepEqual(gone.head, {
      label: "patch-1",
      ref: "patch-1",
      sha: OID_B,
      user: null,
      repo: null,
    });
  });

  void it("names a review count's approvals so far in its hint, each with who delegated it", () => {
    const j = pullShape(s, draftPull, {
      mergeableState: "blocked",
      blockers: [
        {
          rule: "required_pull_request_reviews",
          reason: "approval required",
          hint: "main is protected: it needs 1 more approving review",
          scope: "pull",
          counted: [
            { by: 22, delegatedBy: [11] },
            { by: 44, delegatedBy: [] },
          ],
        },
      ],
    });
    assert.deepEqual(
      j.merge_blockers?.map((b) => b.hint),
      [
        "main is protected: it needs 1 more approving review. Counted so far: pat (delegated by acme); acme/fixer",
      ],
    );
  });

  void it("shows a live fork's head repo, and refuses one it can't name", () => {
    const live = {
      ...deletedHeadPull,
      head: { ...deletedHeadPull.head, goneAt: null },
    };
    const j = pullShape(s, live);
    assert.equal(j.head.repo?.full_name, "pat/web");
    assert.equal(j.head.repo.fork, true);
    assert.equal(j.head.repo.url, "https://githost.test/api/v3/repos/pat/web");
    assert.throws(() => pullShape({ ...s, forks: () => undefined }, live));
  });

  void it("names the requested teams the reader may see, and leaves out the rest", () => {
    const j = pullShape(
      {
        ...s,
        teams: {
          org: { id: 7, login: "acme" },
          named: (id) =>
            id === 7_000_003
              ? { id: 7_000_003, slug: "core", name: "Core", members: null }
              : undefined,
        },
      },
      { ...draftPull, requestedTeams: [7_000_003, 7_000_004] },
    );
    assert.deepEqual(
      j.requested_teams.map((t) => [t.id, t.slug, t.name, t.html_url]),
      [
        [
          7_000_003,
          "core",
          "Core",
          "https://githost.test/orgs/acme/teams/core",
        ],
      ],
    );
    assert.deepEqual(
      pullShape(s, { ...draftPull, requestedTeams: [7_000_003] })
        .requested_teams,
      [],
    );
  });

  void it("shapes conflicts, assignees, reviewers, labels, auto-merge and the queue", () => {
    const j = pullShape(s, {
      ...draftPull,
      draft: false,
      mergeable: "conflicting",
      requestedReviewers: [22],
      issue: {
        ...draftPull.issue,
        assignees: [11],
        labels: [
          {
            labelId: 1,
            name: "bug",
            color: "d73a4a",
            description: null,
            isDefault: true,
          },
        ],
      },
      autoMerge: {
        enabledBy: AGENT,
        method: "rebase",
        commitTitle: null,
        commitMessage: null,
      },
      queue: { position: 2, state: "building", enqueuedAt: T0 },
      queueRequired: true,
    });
    assert.equal(j.mergeable, false);
    assert.equal(j.mergeable_state, "dirty");
    assert.equal(j.assignee?.login, "acme");
    assert.deepEqual(
      j.requested_reviewers.map((r) => r.login),
      ["pat"],
    );
    assert.equal(j.labels[0]?.url, `${API}/labels/bug`);
    assert.equal(j.auto_merge?.enabled_by.login, "acme/fixer");
    assert.equal(j.auto_merge.merge_method, "rebase");
    assert.equal(j.merge_queue_required, true);
    assert.deepEqual(j.merge_queue_entry, {
      pull_number: 2,
      position: 2,
      state: "QUEUED",
      enqueued_at: "2026-12-14T12:00:00Z",
      base_ref: "main",
      head_sha: OID_B,
    });
  });

  void it("shapes one pull's whole queue entry: its state, who queued it, its group and the group's checks", () => {
    const j = pullShape(s, {
      ...draftPull,
      draft: false,
      queue: { position: 1, state: "building", enqueuedAt: T0 },
      queueRequired: true,
      queueEntry: {
        number: 2,
        base: "main",
        position: 1,
        state: "AWAITING_CHECKS",
        enqueuer: AGENT,
        jump: false,
        enqueuedAt: T0,
        head: OID_B,
        group: {
          base: OID_A,
          head: OID_B,
          ref: "refs/heads/gh-readonly-queue/main/pr-2-" + OID_B,
        },
        checks: {
          state: "pending",
          contexts: [{ context: "test", state: "pending" }],
        },
      },
    });
    assert.ok(
      j.merge_queue_entry !== null && "enqueuer" in j.merge_queue_entry,
    );
    const { enqueuer, ...entry } = j.merge_queue_entry;
    assert.equal(enqueuer.login, "acme/fixer");
    assert.deepEqual(entry, {
      pull_number: 2,
      position: 1,
      state: "AWAITING_CHECKS",
      jump: false,
      enqueued_at: "2026-12-14T12:00:00Z",
      base_ref: "main",
      head_sha: OID_B,
      merge_group: {
        head_sha: OID_B,
        head_ref: "refs/heads/gh-readonly-queue/main/pr-2-" + OID_B,
        base_sha: OID_A,
      },
      checks: {
        state: "pending",
        contexts: [{ name: "test", state: "pending" }],
      },
    });
  });
});

void describe("reviews", () => {
  void it("shapes the fixture review", () => {
    const j = reviewShape(s, review);
    assert.equal(j.id, 1);
    assert.deepEqual(parseNodeId(j.node_id), {
      type: "PullRequestReview",
      repoId: 1001,
      owner: "acme",
      name: "web",
      key: "1",
    });
    assert.equal(j.user.login, "acme");
    assert.equal(j.state, "CHANGES_REQUESTED");
    assert.equal(j.html_url, `${PAGE}/pull/4#pullrequestreview-1`);
    assert.equal(j.pull_request_url, `${API}/pulls/4`);
    assert.equal(j.submitted_at, "2026-12-14T12:00:03Z");
    assert.equal(j.commit_id, OID_B);
  });
  void it("leaves a pending review's submitted_at out", () => {
    const j = reviewShape(s, {
      ...review,
      state: "PENDING",
      submittedAt: null,
    });
    assert.equal("submitted_at" in j, false);
  });
});

void describe("review comments and threads", () => {
  void it("shapes a review comment", () => {
    const j = reviewCommentShape(s, reviewComment);
    assert.equal(j.url, `${API}/pulls/comments/5`);
    assert.equal(j.html_url, `${PAGE}/pull/4#discussion_r5`);
    assert.equal(j.pull_request_url, `${API}/pulls/4`);
    assert.equal(parseNodeId(j.node_id)?.type, "PullRequestReviewComment");
    assert.equal(j.pull_request_review_id, 1);
    assert.equal(j.user.login, "acme");
    assert.equal(j.subject_type, "line");
    assert.equal("in_reply_to_id" in j, false);
    assert.equal("thread_resolved" in j, false);
    assert.equal(j.thread_id, 5);
    assert.equal(j.created_at, "2026-12-14T12:00:03Z");
    assert.equal(j.updated_at, j.created_at);
    assert.equal(j.reactions.url, `${API}/pulls/comments/5/reactions`);
    const reply = reviewCommentShape(
      s,
      { ...reviewComment, commentId: 6, inReplyTo: 5, line: null },
      true,
    );
    assert.equal(reply.in_reply_to_id, 5);
    assert.equal(reply.thread_id, 5);
    assert.equal(reply.subject_type, "file");
    assert.equal(reply.thread_resolved, true);
  });

  void it("shapes a resolved thread from its root", () => {
    const j = threadShape(s, {
      threadId: 9,
      pull: 4,
      path: "src/header.css",
      resolved: { at: T0 + 5000, by: CONTRIBUTOR },
      outdated: false,
      comments: [
        reviewComment,
        { ...reviewComment, commentId: 6, inReplyTo: 5 },
      ],
    });
    assert.equal(j.id, 9);
    assert.equal(j.url, `${API}/pulls/4/threads/9`);
    assert.equal(j.line, 12);
    assert.equal(j.is_resolved, true);
    assert.equal(j.is_outdated, false);
    assert.equal(j.resolved_by?.login, "pat");
    assert.equal(j.resolved_at, "2026-12-14T12:00:05Z");
    assert.equal(j.total_comments, 2);
    assert.deepEqual(
      j.comments.map((c) => c.thread_resolved),
      [true, true],
    );
  });
});
