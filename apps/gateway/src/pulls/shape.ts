// GitHub v3 JSON for pull requests, reviews and review comments.
import { authorUser, type CollabCtx, iso, user } from "../issues/http";
import { labelJson, milestoneJson, reactionsJson } from "../issues/shape";
import type { CommentData } from "../issues/store";
import type { PullData, VerdictRow } from "./store";

type C = Pick<CollabCtx, "origin" | "apiBase" | "htmlBase" | "repo" | "node">;

import { nodeId } from "../api/graphql/ids";

const short = (ref: string) => ref.replace(/^refs\/heads\//, "");
/** `owner/name`'s owner: what comes before the first slash (all of it, without one). */
const ownerOf = (full: string) => {
  const i = full.indexOf("/");
  return i < 0 ? full : full.slice(0, i);
};

function repoJson(c: C) {
  return {
    name: c.repo.split("/").pop(),
    full_name: c.repo,
    url: c.apiBase,
    html_url: c.htmlBase,
    private: true,
    fork: false,
  };
}

/** The fork a pull request comes from (`owner/name`). */
function forkJson(c: C, full: string) {
  const enc = full.split("/").map(encodeURIComponent).join("/");
  return {
    name: full.split("/").pop(),
    full_name: full,
    url: `${c.origin}/api/v3/repos/${enc}`,
    html_url: `${c.origin}/${enc}`,
    private: true,
    fork: true,
  };
}

type MethodState = {
  state: string;
  conflicts: string[];
  conflictCommit?: string | null;
};
import type { Blocker } from "./gate";
import type { HeadChecks } from "./checks";
import { type AutoMerge, autoMergeJson } from "./automerge";
import { type Entry, entryState, type ListedEntry } from "./queue";
import type { ThreadData } from "./threads";
import type { Owners } from "./owners";

export interface Live {
  mergeable: boolean | null;
  rebaseable: boolean | null;
  mergeableState:
    | "clean"
    | "dirty"
    | "blocked"
    | "behind"
    | "unstable"
    | "unknown"
    | "draft";
  conflicts: string[] | null;
  /** What stands between the pull request and its merge, for this caller (pulls/gate.ts). */
  blockers?: Blocker[];
  /** Approvals given under delegation: approver → delegators (pulls/gate.ts; githost). */
  delegated?: Record<string, string[]>;
  /** Code owners of the change, when computed now (pulls/owners.ts). */
  codeOwners?: Owners | null;
  /** Per merge method, from the engine's dry run: {merge, squash, rebase}. */
  mergeability: {
    merge: MethodState;
    squash: MethodState;
    rebase: MethodState;
  } | null;
  commits: number | null;
  size: { files: number; additions: number; deletions: number } | null;
}

/** What's known without the engine: the last check, if it was for this head. */
export function stored(d: PullData): Live {
  const ch = d.checked
    ? (JSON.parse(d.checked) as {
        head: string;
        mergeable: string;
        conflicts: string[] | null;
        size: Live["size"];
        commits?: number;
        methods?: Live["mergeability"];
      })
    : null;
  const fresh = ch && ch.head === d.pull.head && d.pull.state !== "merged";
  return {
    mergeable: fresh ? ch.mergeable !== "conflict" : null,
    rebaseable:
      fresh && ch.methods ? ch.methods.rebase.state !== "conflict" : null,
    mergeability: fresh ? (ch.methods ?? null) : null,
    mergeableState: d.pull.draft
      ? "draft"
      : fresh
        ? ch.mergeable === "conflict"
          ? "dirty"
          : "clean"
        : "unknown",
    conflicts: fresh ? ch.conflicts : null,
    // A merged pull request keeps the count its last check saw (its head is in the base by now, so
    // a fresh count would be 0); checks from before the count was kept say nothing.
    commits: ch && ch.head === d.pull.head ? (ch.commits ?? null) : null,
    size: ch && ch.head === d.pull.head ? ch.size : null,
  };
}

export function pullJson(
  c: C,
  d: PullData,
  live: Live = stored(d),
  reviewers: { login: string; kind: string }[] = [],
) {
  const p = d.pull;
  const i = d.issue;
  const url = `${c.apiBase}/pulls/${p.id}`;
  const headRef = p.headRef ? short(p.headRef) : `pull/${p.id}/head`; // fetchable as refs/pull/<n>/head
  const assignees = i.assignees.map((a) => user(c, a.login, a.kind));
  const merged = p.state === "merged";
  return {
    url,
    id: p.id,
    node_id: nodeId("PullRequest", c.node, p.id),
    html_url: `${c.htmlBase}/pull/${p.id}`,
    diff_url: `${c.htmlBase}/pull/${p.id}.diff`,
    patch_url: `${c.htmlBase}/pull/${p.id}.patch`,
    issue_url: `${c.apiBase}/issues/${p.id}`,
    commits_url: `${url}/commits`,
    review_comments_url: `${url}/comments`,
    review_comment_url: `${c.apiBase}/pulls/comments{/number}`,
    comments_url: `${c.apiBase}/issues/${p.id}/comments`,
    number: p.id,
    state: i.state,
    locked: i.locked === 1,
    title: i.title,
    user: authorUser(c, p.author, p.authorKind, {
      id: p.authorId,
      owner: p.authorOwner,
      ownerType: p.authorOwnerType,
    }),
    body: i.body || null,
    labels: i.labels.map((l) => labelJson(c, l)),
    milestone: i.milestoneRow ? milestoneJson(c, i.milestoneRow) : null,
    active_lock_reason: null,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_at: iso(i.closedAt),
    merged_at: merged ? iso(i.closedAt) : null,
    merge_commit_sha: p.mergedOid,
    assignee: assignees[0] ?? null,
    assignees,
    requested_reviewers: reviewers.map((r) => user(c, r.login, r.kind)),
    requested_teams: [],
    head: p.headRepo
      ? {
          label: `${ownerOf(p.headRepo)}:${headRef}`,
          ref: headRef,
          sha: p.head,
          user: user(c, ownerOf(p.headRepo), null),
          repo: p.headGone ? null : forkJson(c, p.headRepo),
        }
      : {
          label: headRef,
          ref: headRef,
          sha: p.head,
          user: user(c, p.author, p.authorKind),
          repo: repoJson(c),
        },
    base: {
      label: short(p.target),
      ref: short(p.target),
      sha: p.base,
      user: null,
      repo: repoJson(c),
    },
    author_association: p.authorAssociation ?? "COLLABORATOR",
    draft: p.draft === 1,
    merged,
    mergeable: merged ? null : live.mergeable,
    rebaseable: merged ? null : live.rebaseable,
    mergeable_state: merged ? "unknown" : live.mergeableState,
    ...(live.blockers && !merged ? { merge_blockers: live.blockers } : {}),
    // githost (delegation): approvals the gate counts that were given under delegation, with the chain.
    ...(live.delegated && Object.keys(live.delegated).length
      ? {
          delegated_approvals: Object.entries(live.delegated).map(
            ([by, via]) => ({
              user: user(c, by, null),
              delegated_by: via.map((l) => user(c, l, null)),
            }),
          ),
        }
      : {}),
    ...(live.codeOwners
      ? { code_owners: codeOwnersJson(live.codeOwners) }
      : {}),
    merged_by: merged ? user(c, p.mergedBy, null) : null,
    comments: i.comments,
    review_comments: d.reviewComments,
    maintainer_can_modify: false,
    commits: live.commits,
    additions: live.size?.additions ?? null,
    deletions: live.size?.deletions ?? null,
    changed_files: live.size?.files ?? null,
    // githost additions: the review model behind the PR, and who it waits on.
    review_state: p.state,
    revision: p.revision,
    // Ours: the ref git fetches the head from (refs/reviews/<n> is internal, never advertised).
    source: `refs/pull/${p.id}/head`,
    topic: p.topic,
    merge_method: p.mergeMethod,
    conflicts: live.conflicts,
    mergeability: merged ? null : live.mergeability,
    waiting_on: p.waitingOn,
    // The head's checks, as the review index has them: {state, failing: [{name, required, url}]} | null.
    checks: p.checks ? (JSON.parse(p.checks) as HeadChecks) : null,
    // GitHub's auto_merge: who enabled it and how (pulls/automerge.ts), or null.
    // Ours: provenance (docs/api/record.md "Provenance"): the pull's sessions and the agents that pushed it.
    ...(d.provenance ? { provenance: d.provenance } : {}),
    auto_merge: autoMergeJson(
      p.autoMerge ? (JSON.parse(p.autoMerge) as AutoMerge) : null,
      (login, kind) => user(c, login, kind),
    ),
    // githost (docs/api/pulls.md "Merge queue"; GitHub has these in GraphQL only): whether the base
    // merges through a queue (isMergeQueueEnabled), and this pull request's entry, or null.
    ...(d.queueRequired !== undefined
      ? { merge_queue_required: d.queueRequired }
      : {}),
    ...(d.queue !== undefined
      ? {
          merge_queue_entry:
            d.queue && !merged ? queueEntryJson(c, d.queue) : null,
        }
      : {}),
  };
}

/** A merge queue entry (GitHub's MergeQueueEntry, in REST's spelling). */
export function queueEntryJson(
  c: C,
  e: Entry & {
    position: number;
    pr?: ListedEntry["pr"];
    checks?: ListedEntry["checks"];
  },
) {
  return {
    // In the branch's list (GET /merge-queue): the pull request's title and author, and the
    // group head's required checks (state, and which fail or haven't reported).
    ...(e.pr !== undefined
      ? {
          title: e.pr?.title ?? null,
          user: e.pr
            ? authorUser(
                c,
                e.pr.author,
                e.pr.authorKind as Parameters<typeof authorUser>[2],
                {
                  id: e.pr.authorId,
                  owner: e.pr.owner,
                  ownerType: e.pr.ownerType,
                },
              )
            : null,
        }
      : {}),
    ...(e.checks !== undefined ? { checks: e.checks } : {}),
    pull_number: e.pull,
    position: e.position,
    state: entryState(e.state),
    enqueued_at: iso(e.enqueued_at),
    enqueuer: user(c, e.enqueuer, e.enqueuer_kind),
    jump: e.jump === 1,
    solo: false,
    base_ref: short(e.base),
    head_sha: e.head,
    // The group: what will land, on its temporary branch, and what it was built on.
    merge_group: e.group_head
      ? {
          head_sha: e.group_head,
          head_ref: e.group_ref,
          base_sha: e.group_base,
        }
      : null,
  };
}

export function reviewJson(c: C, n: number, v: VerdictRow) {
  return {
    id: v.id,
    node_id: nodeId("PullRequestReview", c.node, v.id),
    user: authorUser(c, v.by, v.byKind, {
      id: v.byId,
      owner: v.byOwner,
      ownerType: v.byOwnerType,
    }),
    body: v.body,
    state: v.state,
    html_url: `${c.htmlBase}/pull/${n}#pullrequestreview-${v.id}`,
    pull_request_url: `${c.apiBase}/pulls/${n}`,
    author_association: "COLLABORATOR",
    submitted_at: iso(v.at),
    commit_id: v.commitId,
    // githost: the revision it judged (a later push dismisses approvals).
    revision: v.revision,
    // githost (delegation): who delegated the decision this review answered, in order.
    delegated_by: v.delegatedBy
      ? (JSON.parse(v.delegatedBy) as string[]).map((l) => user(c, l, null))
      : [],
  };
}

export function reviewCommentJson(c: C, m: CommentData) {
  const url = `${c.apiBase}/pulls/comments/${m.id}`;
  return {
    url,
    id: m.id,
    node_id: nodeId("PullRequestReviewComment", c.node, m.id),
    pull_request_review_id: m.pullReview,
    diff_hunk: m.diffHunk ?? "",
    path: m.path,
    commit_id: m.commitId,
    original_commit_id: m.originalCommitId,
    user: authorUser(c, m.author, m.authorKind, {
      id: m.authorId,
      owner: m.authorOwner,
      ownerType: m.authorOwnerType,
    }),
    body: m.body,
    created_at: iso(m.at),
    updated_at: iso(m.updatedAt ?? m.at),
    html_url: `${c.htmlBase}/pull/${m.issue}#discussion_r${m.id}`,
    pull_request_url: `${c.apiBase}/pulls/${m.issue}`,
    author_association: "COLLABORATOR",
    in_reply_to_id: m.inReplyTo ?? undefined,
    start_line: m.startLine,
    original_start_line: m.originalStartLine,
    start_side: m.startSide,
    line: m.line,
    original_line: m.originalLine,
    side: m.side ?? "RIGHT",
    subject_type: m.line === null ? "file" : "line",
    reactions: reactionsJson(c, url, m.reactions),
    // githost: the review thread this comment is in (its root's id) and whether it's resolved.
    thread_id: m.inReplyTo ?? m.id,
    thread_resolved: m.threadResolvedAt !== null,
  };
}

/** A review thread (pulls/threads.ts): GitHub's PullRequestReviewThread, in REST. */
export function threadJson(c: C, n: number, t: ThreadData, head: string) {
  const r = t.root;
  return {
    id: r.id,
    node_id: btoa(`PRRT_${r.id}`),
    url: `${c.apiBase}/pulls/${n}/threads/${r.id}`,
    path: r.path,
    line: r.line,
    start_line: r.startLine,
    side: r.side ?? "RIGHT",
    original_line: r.originalLine,
    original_commit_id: r.originalCommitId,
    commit_id: r.commitId,
    // As the pull request page decides it (apps/web/src/lib/threads.ts).
    is_outdated: r.line === null || (!!r.commitId && r.commitId !== head),
    is_resolved: r.resolvedAt !== null,
    resolved_by: r.resolvedBy ? user(c, r.resolvedBy, r.resolvedByKind) : null,
    resolved_at: r.resolvedAt ? iso(r.resolvedAt) : null,
    comments: t.comments.map((m) => reviewCommentJson(c, m)),
    total_comments: t.comments.length + t.more,
  };
}

/**
 * GET pull's `code_owners` (docs/api/pulls.md "Code owners"): the sets with the paths each decides,
 * and the paths no one owns. Results stored before the engine counted paths lack the counts,
 * and they stay absent here until the next pass (a new head or base tip) fills them.
 */
export function codeOwnersJson(o: Owners) {
  return {
    file: o.file,
    sets: o.sets.map((s) => ({
      pattern: s.pattern,
      owners: s.owners,
      ...(s.paths !== undefined
        ? { paths: s.paths, sample: s.sample ?? [] }
        : {}),
    })),
    ...(o.unowned !== undefined
      ? { unowned: o.unowned, unowned_sample: o.unowned_sample ?? [] }
      : {}),
    truncated: o.truncated,
  };
}
