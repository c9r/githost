// GitHub's issue, issue comment, label, milestone and reactions JSON (docs/api/v3.md), from Repo's
// own values (apps/repo's Issues.Val, CommentVal, LabelVal, MilestoneVal). The Facts interfaces
// name exactly the fields these shapes read, with Repo's names and types, so Repo's values pass.
import { issueId, issueTypeNodeId, nodeId } from "./ids.ts";
import { issueSlug } from "@githost/lib/record-page";
import {
  actor,
  person,
  reachShape,
  repoApiUrl,
  repoPageUrl,
  performedVia,
  type ActorFacts,
  type ReachFacts,
  type Shaping,
} from "./people.ts";
import { iso, textOrNull } from "./time.ts";

/** GitHub's reaction contents, in its order. */
export const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
] as const;
export type Reaction = (typeof REACTIONS)[number];

/** Issues.ReactionCounts. */
export interface ReactionCountsFacts {
  readonly total: number;
  readonly counts: Readonly<Record<Reaction, number>>;
}

/** Issues.LabelVal. */
export interface LabelFacts {
  readonly labelId: number;
  readonly name: string;
  readonly color: string;
  readonly description: string | null;
  readonly isDefault: boolean;
}

/** Issues.MilestoneVal. */
export interface MilestoneFacts {
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly dueOn: number | null;
  readonly state: "open" | "closed";
  readonly creator: ActorFacts;
  readonly openIssues: number;
  readonly closedIssues: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

/** Issues.Val: an issue, or a pull request's issue part. */
/** Where an imported issue or comment came from (Issues.ImportedFrom). */
export interface ImportedFromFacts {
  readonly path?: string | undefined;
  readonly sha: string | null;
  readonly identity: string;
  readonly credit: "push" | "mapped" | "placeholder" | "ghost";
  readonly mappedIn: string | null;
}

export interface IssueFacts {
  /** The file it is, for an issue file (docs/api/issues.md, "Numbers for issue files"). */
  readonly file?: FileFacts | undefined;
  /** Where it was imported from; absent when it wasn't. */
  readonly importedFrom?: ImportedFromFacts | undefined;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: ActorFacts;
  readonly isPull: boolean;
  readonly state: "open" | "closed";
  readonly stateReason:
    | "completed"
    | "not_planned"
    | "reopened"
    | "duplicate"
    | null;
  readonly locked: boolean;
  /** Why it was locked, as GitHub words it (off-topic, too heated, resolved, spam); null or absent when it isn't. */
  readonly lockReason?: string | null | undefined;
  readonly labels: readonly LabelFacts[];
  readonly assignees: readonly number[];
  readonly milestone: MilestoneFacts | null;
  readonly comments: number;
  readonly reactions: ReactionCountsFacts;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly closedBy: ActorFacts | null;
  /** Its parent's number (sub-issues), null for none. */
  readonly parent: number | null;
  /** Its sub-issues, counted. */
  readonly subIssues: { readonly total: number; readonly completed: number };
  /** Its dependencies, open and all. */
  readonly dependencies: {
    readonly blockedBy: number;
    readonly blocking: number;
    readonly totalBlockedBy: number;
    readonly totalBlocking: number;
  };
  /** Its issue type (its owner's), null for none. */
  readonly type: IssueTypeFacts | null;
}

/** An organization's issue type (Issues.TypeVal, IssueTypes.Val). */
export interface IssueTypeFacts {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** GitHub's issue type JSON (`owner`: its organization's login). */
export function issueTypeShape(owner: string, t: IssueTypeFacts) {
  return {
    id: t.typeId,
    node_id: issueTypeNodeId(owner, t.typeId),
    name: t.name,
    description: t.description,
    color: t.color,
    created_at: iso(t.createdAt),
    updated_at: iso(t.updatedAt),
    is_enabled: t.isEnabled,
  };
}

/** Issues.File, the parts shown. */
export interface FileFacts {
  readonly path: string;
  readonly branch: string | null;
  readonly truncated: boolean;
  /** What its commit's author line names, where that isn't who pushed it. */
  readonly claimed?: string | undefined;
}

/** Issues.MentionHeard: an agent a comment mentions, and when it heard it. */
export interface MentionedFacts {
  readonly accountId: number;
  readonly heard: {
    readonly at: number;
    readonly session: string | null;
  } | null;
}

/**
 * Ours (program#379): the agents a comment mentions, and when each heard it, as on a steering note
 * in an agent's stream. The caller's own share of them, decided before shaping; left out when none.
 */
export const mentionedShape = (
  s: Shaping,
  mentioned: readonly MentionedFacts[] | undefined,
) =>
  mentioned === undefined || mentioned.length === 0
    ? {}
    : {
        mentioned: mentioned.map((m) => {
          const a = s.people(m.accountId);
          return {
            login: a.login,
            type: a.type,
            read_at: m.heard === null ? null : iso(m.heard.at),
            read_in:
              m.heard === null || m.heard.session === null
                ? null
                : { session: m.heard.session, at: iso(m.heard.at) },
          };
        }),
      };

/** Issues.CommentVal. */
export interface CommentFacts {
  readonly file?: FileFacts | undefined;
  readonly importedFrom?: ImportedFromFacts | undefined;
  readonly commentId: number;
  readonly issue: number;
  readonly author: ActorFacts;
  readonly body: string;
  readonly reactions: ReactionCountsFacts;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly reach?: readonly ReachFacts[] | undefined;
  readonly mentioned?: readonly MentionedFacts[] | undefined;
}

/** GitHub's `reactions` rollup on an issue, a comment or a review comment (`url`: the subject's). */
export function reactionsShape(url: string, r: ReactionCountsFacts) {
  return {
    url: `${url}/reactions`,
    total_count: r.total,
    "+1": r.counts["+1"],
    "-1": r.counts["-1"],
    laugh: r.counts.laugh,
    confused: r.counts.confused,
    heart: r.counts.heart,
    hooray: r.counts.hooray,
    rocket: r.counts.rocket,
    eyes: r.counts.eyes,
  };
}

export function labelShape(s: Shaping, l: LabelFacts) {
  return {
    id: l.labelId,
    node_id: nodeId("Label", s.repo, l.name),
    url: `${repoApiUrl(s.origin, s.repo)}/labels/${encodeURIComponent(l.name)}`,
    name: l.name,
    color: l.color,
    default: l.isDefault,
    description: l.description,
  };
}

export function milestoneShape(s: Shaping, m: MilestoneFacts) {
  const api = repoApiUrl(s.origin, s.repo);
  return {
    url: `${api}/milestones/${m.number}`,
    html_url: `${repoPageUrl(s.origin, s.repo)}/milestone/${m.number}`,
    labels_url: `${api}/milestones/${m.number}/labels`,
    id: m.number,
    node_id: nodeId("Milestone", s.repo, m.number),
    number: m.number,
    state: m.state,
    title: m.title,
    description: m.description,
    creator: actor(s, m.creator),
    open_issues: m.openIssues,
    closed_issues: m.closedIssues,
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt),
    closed_at: iso(m.closedAt),
    due_on: iso(m.dueOn),
  };
}

/**
 * GitHub's issue. A pull request's issue part gets its `pull_request` block; `mergedAt` is the
 * pull's merge time (Repo keeps it on the pull, not its issue part), null when not merged.
 */
/** Ours: the file an issue or a comment is; `truncated` only when its body here is cut short. */
const githostFile = (f: FileFacts | undefined) =>
  f === undefined
    ? {}
    : {
        githost: {
          path: f.path,
          branch: f.branch,
          ...(f.truncated ? { truncated: true } : {}),
          // Words anyone can write in a commit: `user` is who githost saw push it.
          ...(f.claimed === undefined ? {} : { claimed_author: f.claimed }),
        },
      };

/**
 * githost's `imported_from` on an imported issue or comment (docs/api/issues.md, "Importing an issue
 * file"): the commit it came from, the identity that commit named, and how githost credited it.
 */
const importedFromShape = (f: ImportedFromFacts | undefined) =>
  f === undefined
    ? {}
    : {
        imported_from: {
          ...(f.path === undefined ? {} : { path: f.path }),
          sha: f.sha,
          identity: f.identity,
          credit: f.credit,
          mapped_in: f.mappedIn,
        },
      };

/** GitHub's sub_issues_summary: the sub-issues, those closed, and the share closed, in whole percent. */
export function subIssuesSummary(c: {
  readonly total: number;
  readonly completed: number;
}) {
  return {
    total: c.total,
    completed: c.completed,
    percent_completed:
      c.total === 0 ? 0 : Math.floor((c.completed * 100) / c.total),
  };
}

/** GitHub's issue_dependencies_summary: the open issues each way, and all of them (total_*). */
export function dependenciesSummary(c: IssueFacts["dependencies"]) {
  return {
    blocked_by: c.blockedBy,
    blocking: c.blocking,
    total_blocked_by: c.totalBlockedBy,
    total_blocking: c.totalBlocking,
  };
}

export function issueShape(
  s: Shaping,
  i: IssueFacts,
  mergedAt: number | null = null,
) {
  const api = repoApiUrl(s.origin, s.repo);
  const page = repoPageUrl(s.origin, s.repo);
  const url = `${api}/issues/${i.number}`;
  const assignees = i.assignees.map((id) => person(s, id));
  return {
    id: issueId(s.repo.id, i.number),
    node_id: nodeId(i.isPull ? "PullRequest" : "Issue", s.repo, i.number),
    url,
    repository_url: api,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url:
      i.file === undefined
        ? `${page}/${i.isPull ? "pull" : "issues"}/${i.number}`
        : `${page}/issues/${issueSlug(i.file.path).split("/").map(encodeURIComponent).join("/")}`,
    number: i.number,
    state: i.state,
    state_reason: i.stateReason,
    title: i.title,
    // Repo keeps no body as ""; GitHub's JSON says null.
    body: textOrNull(i.body),
    user: actor(s, i.author),
    performed_via_github_app: performedVia(s, i.author),
    labels: i.labels.map((l) => labelShape(s, l)),
    assignee: assignees[0] ?? null,
    assignees,
    milestone: i.milestone === null ? null : milestoneShape(s, i.milestone),
    locked: i.locked,
    active_lock_reason: i.locked ? (i.lockReason ?? null) : null,
    comments: i.comments,
    ...(i.isPull
      ? {
          pull_request: {
            url: `${api}/pulls/${i.number}`,
            html_url: `${page}/pull/${i.number}`,
            diff_url: `${page}/pull/${i.number}.diff`,
            patch_url: `${page}/pull/${i.number}.patch`,
            merged_at: iso(mergedAt),
          },
        }
      : {}),
    closed_at: iso(i.closedAt),
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_by: i.closedBy === null ? null : actor(s, i.closedBy),
    author_association: "COLLABORATOR",
    reactions: reactionsShape(url, i.reactions),
    ...(i.isPull
      ? {}
      : {
          type: i.type === null ? null : issueTypeShape(s.repo.owner, i.type),
          sub_issues_summary: subIssuesSummary(i.subIssues),
          issue_dependencies_summary: dependenciesSummary(i.dependencies),
          parent_issue_url:
            i.parent === null ? null : `${api}/issues/${i.parent}`,
        }),
    ...githostFile(i.file),
    ...importedFromShape(i.importedFrom),
  };
}

export function commentShape(s: Shaping, m: CommentFacts) {
  const api = repoApiUrl(s.origin, s.repo);
  const url = `${api}/issues/comments/${m.commentId}`;
  return {
    id: m.commentId,
    node_id: nodeId("IssueComment", s.repo, m.commentId),
    url,
    html_url: `${repoPageUrl(s.origin, s.repo)}/issues/${m.issue}#issuecomment-${m.commentId}`,
    issue_url: `${api}/issues/${m.issue}`,
    body: m.body,
    user: actor(s, m.author),
    performed_via_github_app: performedVia(s, m.author),
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt ?? m.createdAt),
    author_association: "COLLABORATOR",
    reactions: reactionsShape(url, m.reactions),
    ...githostFile(m.file),
    ...importedFromShape(m.importedFrom),
    ...reachShape(s, m.reach),
    ...mentionedShape(s, m.mentioned),
  };
}
