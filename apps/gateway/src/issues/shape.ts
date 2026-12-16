// GitHub v3 JSON for issues, comments, labels, milestones, reactions and issue events.
import { repoHtmlUrl } from "../accounts/names";
import { authorUser, type CollabCtx, iso, user } from "./http";
import { nodeId } from "../api/graphql/ids";
import type { Conversation, Subject } from "../conversations/model";
import type { Kind } from "../directory/directory";
import type {
  CommentData,
  IssueData,
  IssueEventRow,
  LabelRow,
  MilestoneRow,
  ReactionCounts,
  ReactionRow,
} from "./store";
import { noReactions } from "./store";
import { choicesOf, reachField } from "./reach";

type C = Pick<CollabCtx, "origin" | "apiBase" | "htmlBase" | "node">;

export function labelJson(c: C, l: LabelRow) {
  return {
    id: l.id,
    node_id: nodeId("Label", c.node, l.name),
    url: `${c.apiBase}/labels/${encodeURIComponent(l.name)}`,
    name: l.name,
    color: l.color,
    default: false,
    description: l.description,
  };
}

export function milestoneJson(c: C, m: MilestoneRow) {
  return {
    url: `${c.apiBase}/milestones/${m.number}`,
    html_url: `${c.htmlBase}/milestone/${m.number}`,
    labels_url: `${c.apiBase}/milestones/${m.number}/labels`,
    id: m.number,
    node_id: nodeId("Milestone", c.node, m.number),
    number: m.number,
    state: m.state,
    title: m.title,
    description: m.description,
    creator: user(c, m.creator, m.creatorKind),
    open_issues: m.openIssues,
    closed_issues: m.closedIssues,
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt),
    closed_at: iso(m.closedAt),
    due_on: iso(m.dueOn),
  };
}

export function reactionsJson(c: C, url: string, r: ReactionCounts) {
  return { url: `${url}/reactions`, ...r };
}

export function issueJson(c: C, i: IssueData) {
  const url = `${c.apiBase}/issues/${i.number}`;
  const assignees = i.assignees.map((a) => user(c, a.login, a.kind));
  return {
    id: i.number,
    node_id: nodeId(i.pull === 1 ? "PullRequest" : "Issue", c.node, i.number),
    url,
    repository_url: c.apiBase,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${c.htmlBase}/${i.pull === 1 ? "pull" : "issues"}/${i.number}`,
    number: i.number,
    state: i.state,
    state_reason: i.stateReason,
    title: i.title,
    // The row keeps no body as ""; GitHub's JSON says null.
    body: i.body === "" ? null : i.body,
    user: authorUser(c, i.author, i.authorKind, {
      id: i.authorId,
      owner: i.authorOwner,
      ownerType: i.authorOwnerType,
    }),
    labels: i.labels.map((l) => labelJson(c, l)),
    assignee: assignees[0] ?? null,
    assignees,
    milestone:
      i.milestoneRow === null ? null : milestoneJson(c, i.milestoneRow),
    locked: i.locked === 1,
    active_lock_reason: null,
    comments: i.comments,
    ...(i.pull === 1
      ? {
          pull_request: {
            url: `${c.apiBase}/pulls/${i.number}`,
            html_url: `${c.htmlBase}/pull/${i.number}`,
            diff_url: `${c.htmlBase}/pull/${i.number}.diff`,
            patch_url: `${c.htmlBase}/pull/${i.number}.patch`,
            merged_at: iso(i.pr?.mergedAt),
          },
        }
      : {}),
    closed_at: iso(i.closedAt),
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_by:
      i.closedBy === null
        ? null
        : authorUser(c, i.closedBy, i.closedByKind, {
            id: i.closedById,
            owner: i.closedByOwner,
            ownerType: i.closedByOwnerType,
          }),
    author_association: "COLLABORATOR",
    reactions: reactionsJson(c, url, i.reactions),
  };
}

export function commentJson(c: C, m: CommentData) {
  const url = `${c.apiBase}/issues/comments/${m.id}`;
  return {
    id: m.id,
    node_id: nodeId("IssueComment", c.node, m.id),
    url,
    html_url: `${c.htmlBase}/issues/${m.issue}#issuecomment-${m.id}`,
    issue_url: `${c.apiBase}/issues/${m.issue}`,
    body: m.body,
    user: authorUser(c, m.author, m.authorKind, {
      id: m.authorId,
      owner: m.authorOwner,
      ownerType: m.authorOwnerType,
    }),
    created_at: iso(m.at),
    updated_at: iso(m.updatedAt ?? m.at),
    author_association: "COLLABORATOR",
    reactions: reactionsJson(c, url, m.reactions),
    // Ours: the agents its commenter asked to look now (issues/reach.ts); absent when none.
    ...reachField(choicesOf(m.reach)),
  };
}

export function reactionJson(c: C, r: ReactionRow) {
  return {
    id: r.id,
    node_id: btoa(`REA_${r.id}`),
    user: user(c, r.user, r.userKind),
    content: r.content,
    created_at: iso(r.at),
  };
}

/** `live`: this repository's cross-reference sources as they are now (issues/store.ts issueEvents). */
export function issueEventJson(
  c: C,
  e: IssueEventRow,
  live?: Map<number, IssueData>,
) {
  const d = JSON.parse(e.data) as Record<string, unknown>;
  // A rename's `changes: {title: {from}}`.
  const renamed =
    typeof d.changes === "object" && d.changes !== null && "title" in d.changes
      ? d.changes.title
      : undefined;
  const renamedFrom =
    typeof renamed === "object" && renamed !== null && "from" in renamed
      ? renamed.from
      : undefined;
  return {
    id: e.id,
    node_id: btoa(`IE_${e.id}`),
    url: `${c.apiBase}/issues/events/${e.id}`,
    actor: authorUser(c, e.actor, e.actorKind, {
      id: e.actorId,
      owner: e.actorOwner,
      ownerType: e.actorOwnerType,
    }),
    event:
      e.event === "synchronize"
        ? "head_ref_force_pushed"
        : e.event === "opened"
          ? "opened"
          : e.event,
    commit_id:
      (d.commit_id as string | undefined) ??
      (d.merge_commit_sha as string | undefined) ??
      (d.after as string | undefined) ??
      null,
    commit_url: null,
    created_at: iso(e.at),
    ...(d.label !== undefined ? { label: d.label } : {}),
    ...(typeof d.assignee === "string"
      ? {
          assignee: user(
            c,
            d.assignee,
            (d.assignee_kind as Kind | undefined) ?? null,
          ),
        }
      : {}),
    ...(typeof d.requested_reviewer === "string"
      ? {
          requested_reviewer: user(
            c,
            d.requested_reviewer,
            (d.requested_reviewer_kind as Kind | undefined) ?? null,
          ),
        }
      : {}),
    ...(renamed !== undefined ? { rename: { from: renamedFrom } } : {}),
    // A numbered issue moved on the repository's board, in GitHub's project card shape.
    ...(e.event === "moved_columns_in_project"
      ? {
          project_card: {
            column_name: d.column,
            previous_column_name: d.from ?? null,
          },
        }
      : {}),
    ...(d.milestone !== undefined
      ? { milestone: { number: d.milestone } }
      : {}),
    ...(d.state_reason !== undefined ? { state_reason: d.state_reason } : {}),
    ...(d.pull_request !== undefined
      ? {
          pull_request: {
            number: d.pull_request,
            url: `${c.apiBase}/pulls/${d.pull_request as number}`,
          },
        }
      : {}),
    ...(e.event === "cross-referenced" && d.source !== undefined
      ? { source: crossSource(c, d.source as CrossSource, live) }
      : {}),
    ...(e.event.startsWith("review_thread_")
      ? { thread_id: d.thread_id, path: d.path }
      : {}),
    // githost (delegation, repo/decisions.ts): decision_asked, _delegated, _decided, _taken_back, _reopened.
    ...(e.event.startsWith("decision_")
      ? { decision: decisionEventJson(c, d) }
      : {}),
    // githost (pushhooks/): auto-merge a push hook refused, with git's lines.
    ...(e.event === "auto_merge_refused" ? { reason: d.reason ?? null } : {}),
    // The merge queue (pulls/queue.ts): GraphQL's AddedToMergeQueueEvent and RemovedFromMergeQueueEvent fields.
    ...(e.event === "added_to_merge_queue" && typeof d.enqueuer === "string"
      ? { enqueuer: user(c, d.enqueuer, null) }
      : {}),
    ...(e.event === "removed_from_merge_queue"
      ? {
          reason: d.reason ?? null,
          detail: d.detail ?? null,
          before_commit:
            typeof d.before_commit === "string"
              ? { sha: d.before_commit }
              : null,
        }
      : {}),
    // Retiring an agent (pulls/store.ts handBack): the work it held, handed back to its creator.
    ...(typeof d.handed_from === "string"
      ? { handed_from: user(c, d.handed_from, null) }
      : {}),
    ...(e.event === "review_requested" && typeof d.delegated_by === "string"
      ? {
          delegated_by: user(
            c,
            d.delegated_by,
            (d.delegated_by_kind as Kind | undefined) ?? null,
          ),
        }
      : {}),
    issue_number: e.issue,
  };
}

type U = { login: string; type: string };
/** A decision's timeline entry: who holds it, the chain as users, the note, and the outcome. */
function decisionEventJson(c: C, d: Record<string, unknown>) {
  const u = (x: unknown) =>
    typeof x === "object" && x !== null
      ? user(c, (x as U).login, (x as U).type === "Bot" ? "agent" : "user")
      : null;
  const chain = (Array.isArray(d.chain) ? d.chain : []) as {
    from: U;
    to: U;
    note: string | null;
  }[];
  return {
    id: d.decision,
    kind: d.kind,
    holder: u(d.holder),
    delegated_to: u(d.delegated_to),
    note:
      (d.delegate_note as string | undefined) ??
      (d.note as string | undefined) ??
      null,
    chain: chain.map((h) => ({ from: u(h.from), to: u(h.to), note: h.note })),
    decided_by: u(d.decided_by),
    outcome: d.outcome ?? null,
    ...(typeof d.reason === "string" ? { reason: d.reason } : {}),
  };
}

type CrossSource = {
  type: string;
  number: number;
  title: string;
  pull: boolean;
  repo: string;
};

/** GitHub's `source` of a cross-referenced timeline event: the issue (or pull request) that named this one. */
function crossSource(c: C, s: CrossSource, live?: Map<number, IssueData>) {
  const enc = s.repo.split("/").map(encodeURIComponent).join("/");
  const api = `${c.origin}/api/v3/repos/${enc}`;
  const [owner, name] = s.repo.split("/");
  if (owner === undefined || name === undefined)
    throw new Error(`cross-reference source ${s.repo} is not owner/name`);
  // From this repository: GitHub's whole issue as it is now (state, state_reason, closed_at, and
  // a pull request's merged_at), so a reader can tell the reference has since merged or closed.
  const now = live?.get(s.number);
  if (now !== undefined)
    return {
      type: "issue",
      issue: {
        ...issueJson(c, now),
        repository: { full_name: s.repo, url: api },
      },
    };
  return {
    type: "issue",
    issue: {
      number: s.number,
      title: s.title,
      url: `${api}/issues/${s.number}`,
      html_url: `${repoHtmlUrl(c.origin, { owner, name })}/${s.pull ? "pull" : "issues"}/${s.number}`,
      repository: { full_name: s.repo, url: api },
      ...(s.pull ? { pull_request: { url: `${api}/pulls/${s.number}` } } : {}),
    },
  };
}

/** A conversation's author as GitHub's simple user; null when the index didn't find one. */
function whoJson(c: C, w: Conversation["entries"][number]["author"]) {
  return w === null ? null : user(c, w.login ?? w.name, w.kind);
}

/** An issue file's text as GitHub's body: without its title heading (that's `title`), trimmed; null when empty. */
function bodyOf(markdown: string): string | null {
  const text = markdown.replace(/^#[ \t]+[^\n]*\n?/, "").trim();
  return text === "" ? null : text;
}

/**
 * An issue file as GitHub's issue JSON (docs/api/record.md "Numbers for issue files"): its number,
 * title, text, state, labels and assignees from the file, `githost.path` naming it, and its page.
 * No milestone or reactions: a file has none.
 */
export function fileIssueJson(
  c: C,
  n: number,
  v: { subject: Conversation["subject"] | Subject; markdown: string },
) {
  const url = `${c.apiBase}/issues/${n}`;
  const s = v.subject;
  const path = s.path ?? "";
  const assignees = s.assignees.map((a) => user(c, a, null));
  return {
    id: n,
    node_id: nodeId("Issue", c.node, n),
    url,
    repository_url: c.apiBase,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${c.htmlBase}/issues/${path.split("/").map(encodeURIComponent).join("/")}`,
    number: n,
    state: s.state,
    state_reason: s.state === "closed" ? "completed" : null,
    title: s.title,
    body: bodyOf(v.markdown),
    user: whoJson(c, s.author),
    labels: s.labels.map((name) => ({
      id: 0,
      node_id: nodeId("Label", c.node, name),
      url: `${c.apiBase}/labels/${encodeURIComponent(name)}`,
      name,
      color: "ededed",
      default: false,
      description: null,
    })),
    assignee: assignees[0] ?? null,
    assignees,
    milestone: null,
    locked: false,
    active_lock_reason: null,
    comments: s.comments,
    closed_at: null,
    created_at: s.created,
    updated_at: s.updated ?? s.created,
    closed_by: null,
    author_association: "COLLABORATOR",
    reactions: reactionsJson(c, url, noReactions()),
    githost: { path, branch: s.branch },
  };
}

/**
 * An issue file's comment as GitHub's comment JSON: `id` is the one recorded for its file
 * (repo/record.ts commentFileId), which names that file and no other for as long as it's there;
 * `githost.path` names the file.
 */
export function fileCommentJson(
  c: C,
  n: number,
  id: number,
  e: Conversation["entries"][number],
) {
  const url = `${c.apiBase}/issues/comments/${id}`;
  return {
    id,
    node_id: nodeId("IssueComment", c.node, id),
    url,
    html_url: `${c.htmlBase}/issues/${n}#issuecomment-${id}`,
    issue_url: `${c.apiBase}/issues/${n}`,
    body: e.markdown.replace(/\n$/, ""),
    user: whoJson(c, e.author),
    created_at: e.at,
    updated_at: e.edited ?? e.at,
    author_association: "COLLABORATOR",
    reactions: reactionsJson(c, url, noReactions()),
    githost: { path: e.id },
    ...(e.reach !== undefined ? { reach: e.reach } : {}),
  };
}
