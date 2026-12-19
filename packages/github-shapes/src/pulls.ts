// GitHub's pull request, review, review comment and review thread JSON (docs/api/v3.md), from
// Repo's own values (apps/repo's Pulls.Val, ReviewVal, ReviewCommentVal, ReviewThreadVal). Our
// additions are extra fields only. The Facts interfaces name exactly the fields read here.
import { issueId, nodeId } from "./ids.ts";
import { teamShape, type Team } from "./orgs.ts";
import {
  labelShape,
  milestoneShape,
  reactionsShape,
  type IssueFacts,
  type ReactionCountsFacts,
} from "./issues.ts";
import {
  actor,
  person,
  reachShape,
  repoApiUrl,
  repoPageUrl,
  performedVia,
  type ActorFacts,
  type ReachFacts,
  type RepoNaming,
  type Shaping,
} from "./people.ts";
import { iso, textOrNull } from "./time.ts";

export type MergeMethod = "merge" | "squash" | "rebase";

/** Pulls.Branch: one side of a pull. */
export interface BranchFacts {
  readonly ref: string;
  readonly oid: string;
  readonly repoId: number;
}

/** Pulls.Head: the head side; `goneAt` is when the fork holding it was deleted. */
export interface HeadFacts extends BranchFacts {
  readonly goneAt: number | null;
}

/** Pulls.Val. */
export interface PullFacts {
  readonly number: number;
  readonly head: HeadFacts;
  readonly base: BranchFacts;
  /** What this repository has stored of a fork's head; null (or absent) for a head of its own. */
  readonly headCopy?: {
    readonly oid: string | null;
    readonly missing:
      | "too-large"
      | "repo-limit"
      | "unreadable"
      | "gone"
      | "failed"
      | null;
  } | null;
  readonly draft: boolean;
  readonly issue: IssueFacts;
  readonly merged: {
    readonly at: number;
    readonly by: ActorFacts;
    readonly oid: string;
    readonly method: MergeMethod;
  } | null;
  readonly mergeable: "clean" | "conflicting" | "unknown";
  readonly reviewState: "none" | "commented" | "approved" | "changes_requested";
  readonly waitingOn: {
    readonly kind: "author" | "reviewers" | "merger" | "nobody";
    readonly accounts: readonly number[];
  };
  readonly requestedReviewers: readonly number[];
  /** The owning org's team ids asked to review (absent: none). */
  readonly requestedTeams?: readonly number[] | undefined;
  readonly autoMerge: {
    readonly enabledBy: ActorFacts;
    readonly method: MergeMethod;
    readonly commitTitle: string | null;
    readonly commitMessage: string | null;
  } | null;
  readonly authorRelation:
    | "owner"
    | "member"
    | "collaborator"
    | "contributor"
    | "first-time"
    | "none";
  /** The size, each null until the engine has counted it. */
  readonly commits: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly reviewComments: number;
  /** Where it stands in its base's queue (a list's row knows no more). */
  readonly queue: {
    readonly position: number;
    readonly state: "queued" | "building" | "landing" | "failed";
    readonly enqueuedAt: number;
  } | null;
  /** Its whole entry, on a read of one pull; null on a list's row, or when it isn't queued. */
  readonly queueEntry: QueueEntryFacts | null;
  readonly queueRequired: boolean;
  readonly sessions:
    | readonly {
        readonly sessionId: string;
        readonly agentId: number;
        readonly attachedAt: number;
      }[]
    | null;
  /** How many sessions the pull has been given, all told; `sessions` lists the newest. */
  readonly sessionsTotal: number | null;
}

/** MergeQueue.EntryVal: a pull's entry in its base's merge queue. */
export interface QueueEntryFacts {
  readonly number: number;
  readonly base: string;
  readonly position: number;
  /** GitHub's MergeQueueEntryState. */
  readonly state:
    | "QUEUED"
    | "AWAITING_CHECKS"
    | "MERGEABLE"
    | "UNMERGEABLE"
    | "LOCKED";
  readonly enqueuer: ActorFacts;
  readonly jump: boolean;
  readonly enqueuedAt: number;
  readonly head: string;
  readonly group: {
    readonly base: string;
    readonly head: string;
    readonly ref: string;
  } | null;
  readonly checks: {
    readonly state: "success" | "failure" | "pending";
    readonly contexts: readonly {
      readonly context: string;
      readonly state: "success" | "failure" | "pending" | "reported";
    }[];
  } | null;
}

/** A fork a pull's head is in: its names, and its owner's account id. */
export interface ForkNaming extends RepoNaming {
  readonly ownerId: number;
  /** Absent: shown private, as the gateway showed every head and base repository. */
  readonly private?: boolean | undefined;
}

/** What a pull's shape needs besides the Shaping every shape takes. */
export interface PullShaping extends Shaping {
  /**
   * What a webhook's pull carries of the repositories its sides are in: this one's whole object, and
   * its owner, whom the sides' labels name (`owner:branch`). Absent in REST, whose sides are short.
   */
  readonly whole?:
    | {
        readonly ownerId: number;
        readonly repository: Readonly<Record<string, unknown>>;
        readonly fork: (f: ForkNaming) => Readonly<Record<string, unknown>>;
      }
    | undefined;
  /** This repository's visibility (absent: private, as the gateway showed it). */
  readonly private?: boolean | undefined;
  /**
   * A head fork by its repository id, from the front's directory read. Undefined only for a fork
   * that was deleted (the head's `goneAt` set) and that the directory no longer names.
   */
  readonly forks: (repoId: number) => ForkNaming | undefined;
  /**
   * The requested teams the reader may see, by the org's team id, and the org they're of; absent
   * (or a team it doesn't name) leaves the team out, as GitHub leaves out one the reader can't see.
   */
  readonly teams?:
    | {
        readonly org: { readonly id: number; readonly login: string };
        readonly named: (teamId: number) => Team | undefined;
      }
    | undefined;
}

/** Pulls.ReviewVal. */
export interface ReviewFacts {
  readonly reviewId: number;
  readonly pull: number;
  readonly author: ActorFacts;
  readonly state:
    | "PENDING"
    | "COMMENTED"
    | "APPROVED"
    | "CHANGES_REQUESTED"
    | "DISMISSED";
  readonly body: string;
  readonly commitOid: string;
  readonly submittedAt: number | null;
  readonly reach?: readonly ReachFacts[] | undefined;
}

export type DiffSide = "LEFT" | "RIGHT";

/** Pulls.ReviewCommentVal. */
export interface ReviewCommentFacts {
  readonly commentId: number;
  readonly pull: number;
  readonly reviewId: number | null;
  readonly author: ActorFacts;
  readonly body: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: DiffSide;
  readonly startLine: number | null;
  readonly startSide: DiffSide | null;
  readonly commitOid: string;
  readonly originalCommitOid: string;
  readonly originalLine: number;
  readonly originalStartLine: number | null;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly reactions: ReactionCountsFacts;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly reach?: readonly ReachFacts[] | undefined;
  /** How its author stood to the repository when they wrote it. */
  readonly authorRelation: keyof typeof ASSOCIATION;
  /** Whether its thread is resolved, where the read says. */
  readonly threadResolved?: boolean | undefined;
}

/** Pulls.ReviewThreadVal. */
export interface ReviewThreadFacts {
  readonly threadId: number;
  readonly pull: number;
  readonly path: string;
  readonly resolved: { readonly at: number; readonly by: ActorFacts } | null;
  readonly outdated: boolean;
  readonly comments: readonly ReviewCommentFacts[];
}

const short = (ref: string) => ref.replace(/^refs\/heads\//, "");

const ASSOCIATION = {
  owner: "OWNER",
  member: "MEMBER",
  collaborator: "COLLABORATOR",
  contributor: "CONTRIBUTOR",
  "first-time": "FIRST_TIME_CONTRIBUTOR",
  none: "NONE",
} as const;

/** GitHub's short repository object on a pull's head and base. */
function branchRepo(
  origin: string,
  r: RepoNaming,
  isPrivate: boolean,
  fork: boolean,
) {
  return {
    name: r.name,
    full_name: `${r.owner}/${r.name}`,
    url: repoApiUrl(origin, r),
    html_url: repoPageUrl(origin, r),
    private: isPrivate,
    fork,
  };
}

/** A side in this repository, as a webhook's pull has it. */
const wholeSide = (
  s: PullShaping,
  whole: NonNullable<PullShaping["whole"]>,
  ref: string,
  sha: string,
) => ({
  label: `${s.repo.owner}:${ref}`,
  ref,
  sha,
  user: person(s, whole.ownerId),
  repo: whole.repository,
});

/** The base side, always this repository's. */
const baseShape = (s: PullShaping, p: PullFacts) => {
  const ref = short(p.base.ref);
  return s.whole === undefined
    ? {
        label: ref,
        ref,
        sha: p.base.oid,
        user: null,
        repo: branchRepo(s.origin, s.repo, s.private ?? true, false),
      }
    : wholeSide(s, s.whole, ref, p.base.oid);
};

/** A resource's links, as GitHub's `_links` writes them. */
const links = <K extends string>(to: Readonly<Record<K, string>>) =>
  Object.fromEntries(
    Object.entries<string>(to).map(([k, href]) => [k, { href }]),
  );

/** The head side: this repository's branch, or a fork's (repo null once the fork is gone). */
function headShape(s: PullShaping, p: PullFacts) {
  const ref = short(p.head.ref);
  if (p.head.repoId === s.repo.id)
    return s.whole === undefined
      ? {
          label: ref,
          ref,
          sha: p.head.oid,
          user: actor(s, p.issue.author),
          repo: branchRepo(s.origin, s.repo, s.private ?? true, false),
        }
      : wholeSide(s, s.whole, ref, p.head.oid);
  const fork = s.forks(p.head.repoId);
  if (fork === undefined) {
    if (p.head.goneAt === null)
      throw new Error(
        `pull ${p.number}: the head's repository ${p.head.repoId} is not named`,
      );
    return { label: ref, ref, sha: p.head.oid, user: null, repo: null };
  }
  return {
    label: `${fork.owner}:${ref}`,
    ref,
    sha: p.head.oid,
    user: person(s, fork.ownerId),
    repo:
      p.head.goneAt !== null
        ? null
        : s.whole === undefined
          ? branchRepo(s.origin, fork, fork.private ?? true, true)
          : s.whole.fork(fork),
  };
}

/** A merge queue entry (GitHub's MergeQueueEntry, in REST): on a pull, and in its base's queue. */
export function queueEntryShape(s: Shaping, e: QueueEntryFacts) {
  return {
    pull_number: e.number,
    position: e.position,
    state: e.state,
    enqueuer: actor(s, e.enqueuer),
    jump: e.jump,
    enqueued_at: iso(e.enqueuedAt),
    base_ref: short(e.base),
    head_sha: e.head,
    // The group: what will land, on its temporary branch, and what it was built on.
    merge_group:
      e.group === null
        ? null
        : {
            head_sha: e.group.head,
            head_ref: e.group.ref,
            base_sha: e.group.base,
          },
    // The required checks at the group's head, as the queue weighs them.
    checks:
      e.checks === null
        ? null
        : {
            state: e.checks.state,
            contexts: e.checks.contexts.map((c) => ({
              name: c.context,
              state: c.state,
            })),
          },
  };
}

/** GitHub's merge queue entry state on a list's row, from Repo's. */
const entryState = (state: "queued" | "building" | "landing" | "failed") =>
  state === "failed"
    ? "UNMERGEABLE"
    : state === "landing"
      ? "LOCKED"
      : "QUEUED";

/**
 * The pull's review state as docs/api/pulls.md has it: merged and closed first, then the reviews'
 * outcome (changes requested reads "rejected"), otherwise open.
 */
function reviewStateOf(
  p: PullFacts,
): "open" | "approved" | "rejected" | "merged" | "closed" {
  if (p.merged !== null) return "merged";
  if (p.issue.state === "closed") return "closed";
  if (p.reviewState === "approved") return "approved";
  if (p.reviewState === "changes_requested") return "rejected";
  return "open";
}

/** Merge.Gate, as the caller meets it: what blocks the merge, and GitHub's mergeable_state. */
export interface GateFacts {
  readonly blockers: readonly {
    readonly rule: string;
    readonly reason: string;
    readonly hint: string;
    /** pull: blocks everyone; you: only this caller. */
    readonly scope: "pull" | "you";
  }[];
  readonly mergeableState: string;
  /** The change's code owners at the pull's head and the base's tip; absent or null while unknown. */
  readonly codeOwners?: CodeOwnersFacts | null | undefined;
}

/** Merge.Owners: the change's code owners, by the names CODEOWNERS gives them. */
export interface CodeOwnersFacts {
  readonly file: string | null;
  readonly sets: readonly {
    readonly pattern: string;
    /** As the engine names them: `login` or `org/team` (CODEOWNERS' `@` dropped, or kept). */
    readonly names: readonly string[];
    readonly paths: number;
    readonly sample: readonly string[];
  }[];
  readonly unowned: number;
  readonly unownedSample: readonly string[];
  readonly truncated: boolean;
  readonly error: string | null;
}

/**
 * Ours, docs/api/pulls.md "Code owners": `{file, sets: [{pattern, owners, paths, sample}], unowned,
 * unowned_sample, truncated, error?}`, owners as logins or `org/team`, lower case (emails left out).
 */
function codeOwnersShape(o: CodeOwnersFacts) {
  return {
    file: o.file,
    sets: o.sets.map((x) => ({
      pattern: x.pattern,
      owners: [
        ...new Set(
          x.names
            .map((n) => (n.startsWith("@") ? n.slice(1) : n).toLowerCase())
            .filter((n) => n.length > 0 && !n.includes("@")),
        ),
      ].sort(),
      paths: x.paths,
      sample: x.sample,
    })),
    unowned: o.unowned,
    unowned_sample: o.unownedSample,
    truncated: o.truncated,
    ...(o.error === null ? {} : { error: o.error }),
  };
}

/**
 * GitHub's pull request. `gate`: what the base's protection says to this caller, on a read of one
 * open pull (null: not asked, and mergeable_state says only what the pull itself does).
 */
export function pullShape(
  s: PullShaping,
  p: PullFacts,
  gate: GateFacts | null = null,
) {
  const i = p.issue;
  const api = repoApiUrl(s.origin, s.repo);
  const page = repoPageUrl(s.origin, s.repo);
  const url = `${api}/pulls/${p.number}`;
  const assignees = i.assignees.map((id) => person(s, id));
  const merged = p.merged !== null;
  const open = !merged && i.state === "open" ? gate : null;
  return {
    url,
    id: issueId(s.repo.id, p.number),
    node_id: nodeId("PullRequest", s.repo, p.number),
    html_url: `${page}/pull/${p.number}`,
    diff_url: `${page}/pull/${p.number}.diff`,
    patch_url: `${page}/pull/${p.number}.patch`,
    issue_url: `${api}/issues/${p.number}`,
    commits_url: `${url}/commits`,
    review_comments_url: `${url}/comments`,
    review_comment_url: `${api}/pulls/comments{/number}`,
    comments_url: `${api}/issues/${p.number}/comments`,
    statuses_url: `${api}/statuses/${p.head.oid}`,
    number: p.number,
    state: i.state,
    locked: i.locked,
    title: i.title,
    user: actor(s, i.author),
    performed_via_github_app: performedVia(s, i.author),
    body: textOrNull(i.body),
    labels: i.labels.map((l) => labelShape(s, l)),
    milestone: i.milestone === null ? null : milestoneShape(s, i.milestone),
    active_lock_reason: i.locked ? (i.lockReason ?? null) : null,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_at: iso(i.closedAt),
    merged_at: iso(p.merged?.at),
    merge_commit_sha: p.merged?.oid ?? null,
    assignee: assignees[0] ?? null,
    assignees,
    requested_reviewers: p.requestedReviewers.map((id) => person(s, id)),
    requested_teams: (p.requestedTeams ?? []).flatMap((id) => {
      const t = s.teams?.named(id);
      return t === undefined || s.teams === undefined
        ? []
        : [teamShape(s.origin, s.teams.org, t)];
    }),
    head: headShape(s, p),
    base: baseShape(s, p),
    _links: links({
      self: url,
      html: `${page}/pull/${p.number}`,
      issue: `${api}/issues/${p.number}`,
      comments: `${api}/issues/${p.number}/comments`,
      review_comments: `${url}/comments`,
      review_comment: `${api}/pulls/comments{/number}`,
      commits: `${url}/commits`,
      statuses: `${api}/statuses/${p.head.oid}`,
    }),
    author_association: ASSOCIATION[p.authorRelation],
    draft: p.draft,
    merged,
    mergeable: merged
      ? null
      : p.mergeable === "unknown"
        ? null
        : p.mergeable === "clean",
    rebaseable: null,
    mergeable_state: merged
      ? "unknown"
      : open !== null
        ? open.mergeableState
        : p.draft
          ? "draft"
          : p.mergeable === "conflicting"
            ? "dirty"
            : p.mergeable,
    merged_by: p.merged === null ? null : actor(s, p.merged.by),
    comments: i.comments,
    review_comments: p.reviewComments,
    maintainer_can_modify: false,
    commits: p.commits,
    additions: p.additions,
    deletions: p.deletions,
    changed_files: p.changedFiles,
    // Ours: the reviews' outcome so far, the ref git fetches the head from, how it merged, and
    // whose move it is.
    review_state: reviewStateOf(p),
    source: `refs/pull/${p.number}/head`,
    // Ours, for a fork's head: the last one this repository has its own copy of, and why it isn't
    // the head's, when it can't be (the pull request then needs its fork).
    ...(p.headCopy == null
      ? {}
      : {
          head_copy: {
            sha: p.headCopy.oid,
            missing: p.headCopy.missing?.replace("-", "_") ?? null,
          },
        }),
    ...(open === null
      ? {}
      : {
          merge_blockers: open.blockers.map((b) => ({
            rule: b.rule,
            reason: b.reason,
            hint: b.hint,
            scope: b.scope,
          })),
          ...(open.codeOwners == null
            ? {}
            : { code_owners: codeOwnersShape(open.codeOwners) }),
        }),
    merge_method: p.merged?.method ?? null,
    waiting_on: {
      kind: p.waitingOn.kind,
      logins: p.waitingOn.accounts.map((id) => s.people(id).login),
    },
    // Ours: provenance, the agent sessions that produced the pull's commits (single-pull reads).
    ...(p.sessions === null
      ? {}
      : {
          provenance: {
            // The newest sessions; `total` all the pull was given, `truncated` when some aren't listed.
            sessions: p.sessions.map((x) => {
              const a = s.people(x.agentId);
              return {
                id: x.sessionId,
                pushed_by: { login: a.login, id: a.id },
                attached_at: iso(x.attachedAt),
              };
            }),
            total: Math.max(p.sessionsTotal ?? 0, p.sessions.length),
            truncated: (p.sessionsTotal ?? 0) > p.sessions.length,
          },
        }),
    auto_merge:
      p.autoMerge === null
        ? null
        : {
            enabled_by: actor(s, p.autoMerge.enabledBy),
            merge_method: p.autoMerge.method,
            commit_title: p.autoMerge.commitTitle,
            commit_message: p.autoMerge.commitMessage,
          },
    // Ours (GitHub has these in GraphQL only): whether the base merges through a queue, and this
    // pull's entry in it.
    merge_queue_required: p.queueRequired,
    merge_queue_entry:
      p.queue === null || merged
        ? null
        : p.queueEntry !== null
          ? queueEntryShape(s, p.queueEntry)
          : {
              pull_number: p.number,
              position: p.queue.position,
              state: entryState(p.queue.state),
              enqueued_at: iso(p.queue.enqueuedAt),
              base_ref: short(p.base.ref),
              head_sha: p.head.oid,
            },
  };
}

export function reviewShape(s: Shaping, v: ReviewFacts) {
  const api = repoApiUrl(s.origin, s.repo);
  const html = `${repoPageUrl(s.origin, s.repo)}/pull/${v.pull}#pullrequestreview-${v.reviewId}`;
  return {
    id: v.reviewId,
    node_id: nodeId("PullRequestReview", s.repo, v.reviewId),
    user: actor(s, v.author),
    performed_via_github_app: performedVia(s, v.author),
    body: v.body,
    state: v.state,
    html_url: html,
    pull_request_url: `${api}/pulls/${v.pull}`,
    _links: links({ html, pull_request: `${api}/pulls/${v.pull}` }),
    author_association: "COLLABORATOR",
    // A pending review hasn't been submitted (GitHub leaves submitted_at out).
    ...(v.state === "PENDING" ? {} : { submitted_at: iso(v.submittedAt) }),
    commit_id: v.commitOid,
    ...reachShape(s, v.reach),
  };
}

/**
 * GitHub's review comment. `resolved`: whether its thread is resolved, when the caller read the
 * thread, else as the comment's read says (our `thread_resolved` is left out when neither does).
 */
export function reviewCommentShape(
  s: Shaping,
  m: ReviewCommentFacts,
  resolved?: boolean,
) {
  const api = repoApiUrl(s.origin, s.repo);
  const url = `${api}/pulls/comments/${m.commentId}`;
  const html = `${repoPageUrl(s.origin, s.repo)}/pull/${m.pull}#discussion_r${m.commentId}`;
  return {
    url,
    id: m.commentId,
    node_id: nodeId("PullRequestReviewComment", s.repo, m.commentId),
    pull_request_review_id: m.reviewId,
    diff_hunk: m.diffHunk,
    path: m.path,
    commit_id: m.commitOid,
    original_commit_id: m.originalCommitOid,
    user: actor(s, m.author),
    performed_via_github_app: performedVia(s, m.author),
    body: m.body,
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt ?? m.createdAt),
    html_url: html,
    pull_request_url: `${api}/pulls/${m.pull}`,
    _links: links({
      self: url,
      html,
      pull_request: `${api}/pulls/${m.pull}`,
    }),
    author_association: ASSOCIATION[m.authorRelation],
    ...(m.inReplyTo === null ? {} : { in_reply_to_id: m.inReplyTo }),
    start_line: m.startLine,
    original_start_line: m.originalStartLine,
    start_side: m.startSide,
    line: m.line,
    original_line: m.originalLine,
    side: m.side,
    subject_type: m.line === null ? "file" : "line",
    reactions: reactionsShape(url, m.reactions),
    // Ours: the thread this comment is in (its root's id), and whether it's resolved.
    thread_id: m.inReplyTo ?? m.commentId,
    ...((resolved ?? m.threadResolved) === undefined
      ? {}
      : { thread_resolved: resolved ?? m.threadResolved }),
    ...reachShape(s, m.reach),
  };
}

/** A review thread: GitHub's PullRequestReviewThread, in REST. A thread has its root comment. */
export function threadShape(s: Shaping, t: ReviewThreadFacts) {
  const root = t.comments[0];
  if (root === undefined)
    throw new Error(`review thread ${t.threadId} has no comments`);
  const resolved = t.resolved !== null;
  return {
    id: t.threadId,
    node_id: btoa(`PRRT_${t.threadId}`),
    url: `${repoApiUrl(s.origin, s.repo)}/pulls/${t.pull}/threads/${t.threadId}`,
    path: t.path,
    line: root.line,
    start_line: root.startLine,
    side: root.side,
    original_line: root.originalLine,
    original_commit_id: root.originalCommitOid,
    commit_id: root.commitOid,
    is_outdated: t.outdated,
    is_resolved: resolved,
    resolved_by: t.resolved === null ? null : actor(s, t.resolved.by),
    resolved_at: iso(t.resolved?.at),
    comments: t.comments.map((m) => reviewCommentShape(s, m, resolved)),
    total_comments: t.comments.length,
  };
}
