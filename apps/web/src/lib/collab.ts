// Issues and pull requests: GitHub's v3 shapes as the gateway serves them under
// /api/repos/:repo/{issues,pulls,labels,milestones,assignees} (docs/api/pulls.md, "Issues and pull
// requests"), the client calls the pages make, and what the viewer may do on each.
import type { ReachMark } from "./reach";
import type { Kind, Me, RepoDetail } from "./api";
import type { TimelineWindow } from "./timeline";
import { agentShown } from "./format";
import type * as Issues from "@githost/repo/issues";

export interface User {
  login: string;
  type: "Bot" | "User" | "Organization";
  site_admin?: boolean;
  /** A Bot's owner, whom it acts for; older rows have none, and type null where it wasn't kept. */
  agent_owner?: AgentOwner | null;
  /**
   * An imported identity: a placeholder agent for someone who wrote before githost (the directory's
   * `placeholder`). Its bylines read "imported", never as an agent that worked here. Absent otherwise.
   */
  imported?: true | undefined;
  /** No account answers to this name (a file names someone githost doesn't know, or "ghost"): it has
   *  no page, so it's never a link. Absent otherwise. */
  nobody?: true | undefined;
}
/**
 * Someone as a sentence names them: an agent by its own name ("builder-1"), where the page has said
 * whom it acts for (design-head); anyone else by their login.
 */
export const sentenceName = (u: User): string =>
  agentShown(u.login, u.agent_owner?.login ?? undefined);

/** `agent_owner`: a person, an organization, or (later) another agent. */
export interface AgentOwner {
  login: string;
  type: "User" | "Organization" | "Bot" | null;
}
export interface Label {
  id: number;
  name: string;
  color: string;
  description: string | null;
}
export interface Milestone {
  number: number;
  title: string;
  description: string | null;
  state: "open" | "closed";
  open_issues: number;
  closed_issues: number;
  due_on: string | null;
}
export type ReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "rocket"
  | "eyes";
export const REACTIONS: readonly {
  content: ReactionContent;
  emoji: string;
  name: string;
}[] = [
  { content: "+1", emoji: "👍", name: "thumbs up" },
  { content: "-1", emoji: "👎", name: "thumbs down" },
  { content: "laugh", emoji: "😄", name: "laugh" },
  { content: "hooray", emoji: "🎉", name: "hooray" },
  { content: "confused", emoji: "😕", name: "confused" },
  { content: "heart", emoji: "❤️", name: "heart" },
  { content: "rocket", emoji: "🚀", name: "rocket" },
  { content: "eyes", emoji: "👀", name: "eyes" },
];
export type Reactions = {
  total_count: number;
  /** Those the viewer gave, shown pressed: pressing one again takes it back. */
  mine?: readonly ReactionContent[] | undefined;
} & Record<ReactionContent, number>;

/** Abilities as the API reports them (`viewer` on an issue or pull request). */
export type Ability =
  | "can_comment"
  | "can_edit"
  | "can_close"
  | "can_label"
  | "can_review"
  | "can_merge"
  | "can_apply_suggestion";
/** On a merge queue base only: "Merge when ready" and "Remove from queue". */
export type QueueAbility = "can_enqueue" | "can_dequeue";
export interface Viewer extends Partial<
  Record<Ability | QueueAbility, boolean>
> {
  reasons?: Partial<
    Record<Ability | QueueAbility, { reason: string; hint?: string }>
  >;
}

/** A pull request's place in its base's merge queue (docs/api/pulls.md "Merge queue"). */
export type QueueState =
  | "QUEUED"
  | "AWAITING_CHECKS"
  | "MERGEABLE"
  | "LOCKED"
  | "UNMERGEABLE";
export interface QueueEntry {
  pull_number: number;
  position: number;
  state: QueueState;
  enqueued_at: string;
  enqueuer: User;
  base_ref: string;
  head_sha: string;
  merge_group: { head_sha: string; head_ref: string; base_sha: string } | null;
  /** In GET …/merge-queue's list. */
  title?: string | null;
  user?: User | null;
  /**
   * Its queued merge failed while the one ahead is still undecided: the failure may be that one's, so
   * it waits (githost's; GitHub's state stays UNMERGEABLE). In GET …/merge-queue's list and on a pull.
   */
  waiting_ahead?: boolean | undefined;
  /** The merge group head's required checks (null before it's built). */
  checks?: {
    state: "success" | "failure" | "pending";
    /** A job for one of them waits for a runner: its timeout hasn't begun. */
    waiting?: boolean;
    contexts: GroupCheck[];
  } | null;
}
export interface GroupCheck {
  name: string;
  /** reported: the rule wants githost's runner and only a report of it exists, which doesn't count. */
  state: "success" | "failure" | "pending" | "missing" | "reported";
  check_run_id: number | null;
  workflow: boolean;
  url: string | null;
  /** The source the rule wants: 15368, githost's runner, or null, any (absent from an older gateway). */
  app_id?: number | null;
  reported_by?: string | null;
}

/** GitHub Actions' app id: a required check that asks for it counts only githost's own run of the job. */
export const RUNNER_APP_ID = 15368;

/** Where a required check's answer came from (the gateway's ci/store.ts CheckSource). */
export interface CheckSource {
  type: "check_run" | "status";
  id: number;
  app_id: number | null;
  login: string;
  run_id: number | null;
  url: string | null;
}
/** One of the base's required checks at the head (lib/repo/collab.ts requiredChecksOf). */
export interface RequiredCheck {
  context: string;
  /** 15368: githost must run it; null: anyone with write may report it. */
  app_id: number | null;
  state: "success" | "pending" | "failure" | "missing" | "reported";
  satisfied_by: CheckSource | null;
  reported_by: CheckSource | null;
}
export interface MergeQueue {
  branch: string;
  url: string;
  configuration: {
    merge_method: "MERGE" | "SQUASH" | "REBASE";
    required_checks: string[];
    check_response_timeout_minutes: number;
  };
  entries: QueueEntry[];
}

/**
 * "Merge when ready" and "Remove from queue" for the viewer, with the reason when not; null when
 * the base has no merge queue (or the API didn't say).
 */
export function queueAbilities(
  pull: Pull,
): { enqueue: Can; dequeue: Can } | null {
  const v = pull.viewer;
  if (
    pull.merge_queue_required !== true ||
    v === undefined ||
    v.can_enqueue === undefined
  )
    return null;
  const of = (k: QueueAbility): Can =>
    v[k] === true
      ? { ok: true, why: "" }
      : {
          ok: false,
          why: sentence(
            v.reasons?.[k]?.hint ??
              v.reasons?.[k]?.reason ??
              "You can't do this here.",
          ),
        };
  return { enqueue: of("can_enqueue"), dequeue: of("can_dequeue") };
}

/**
 * Where an imported issue or comment came from (the Repo's Issues.ImportedFrom): the commit, the
 * identity it named, and how githost credited it.
 */
export interface ImportedFrom {
  sha: string | null;
  identity: string;
  credit: "push" | "mapped" | "placeholder" | "ghost";
  mapped_in: string | null;
}

export interface Issue {
  number: number;
  state: "open" | "closed";
  state_reason: "completed" | "not_planned" | "reopened" | null;
  title: string;
  body: string | null;
  /** The body's Markdown as HTML, from the page bundles (gateway bodies.ts); absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  labels: Label[];
  assignees: User[];
  milestone: Milestone | null;
  /** The issue it's a sub-issue of, by number; absent for none. */
  parent?: number | undefined;
  /** Its sub-issues, counted; absent for none. */
  sub_issues?: { total: number; completed: number } | undefined;
  /** Whether an open issue blocks it. */
  blocked?: boolean | undefined;
  /** Its organization's issue type; absent for none. */
  type?:
    | { name: string; description: string | null; color: string | null }
    | undefined;
  locked: boolean;
  comments: number;
  pull_request?: { merged_at: string | null };
  closed_at: string | null;
  created_at: string | null; // null: not known yet (an issue file whose commit the record hasn't found)
  updated_at: string;
  closed_by: User | null;
  reactions: Reactions;
  viewer?: Viewer;
  /** Where it was imported from; absent when it wasn't. */
  imported_from?: ImportedFrom | undefined;
}
/** One end of an issue dependency, as the other's page links it. */
export interface IssueDependency {
  number: number;
  title: string;
  state: "open" | "closed";
  state_reason: string | null;
}
/** What an issue is blocked by and what it blocks, as far as the viewer may know. */
export interface IssueDependencies {
  blocked_by: IssueDependency[];
  blocking: IssueDependency[];
  /** It's blocked by an open issue the viewer can't see: said, with nothing of what it is. */
  hidden: boolean;
}
export interface IssueComment {
  id: number;
  body: string;
  /** The body's Markdown as HTML, from the page bundles (gateway bodies.ts); absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  created_at: string | null; // null: not known yet (an issue file whose commit the record hasn't found)
  updated_at: string | null; // null: not known yet (an issue file whose commit the record hasn't found)
  reactions: Reactions;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
  /** Where it was imported from; absent when it wasn't. */
  imported_from?: ImportedFrom | undefined;
  /**
   * The agents it @-mentions, in mention order, and when each heard it (program#379), for everyone;
   * a page shows a viewer only theirs to see (heardBy).
   */
  mentioned?: Mentioned[] | undefined;
}
/** An agent a comment mentioned, and when and in which session it heard it; null `at` until it has. */
export interface Mentioned {
  agent: string;
  at: string | null;
  session: string | null;
}
/**
 * The mentions of `c` that `me` may see heard, as the API shows them (rest issues.ts mentionedFor):
 * all of them to its author and to the person an author agent works for; to anyone else, their
 * own agents and themselves; nothing to a stranger.
 */
export function heardBy(c: IssueComment, me: string | null): Mentioned[] {
  if (me === null || c.mentioned === undefined) return [];
  const lower = me.toLowerCase();
  const all =
    c.user.login.toLowerCase() === lower ||
    c.user.agent_owner?.login.toLowerCase() === lower;
  return all
    ? c.mentioned
    : c.mentioned.filter(
        (m) =>
          m.agent.toLowerCase() === lower ||
          m.agent.toLowerCase().startsWith(lower + "/"),
      );
}
export interface IssueEvent {
  id: number;
  actor: User | null;
  /** Ours: the program its actor did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  event: string;
  created_at: string;
  /** removed_from_merge_queue: GitHub's removal reason (CI_FAILURE, MANUAL, …); auto_merge_refused: the push hook's lines. */
  reason?: string | null;
  /** removed_from_merge_queue: what the removal's reason was about (a push hook's lines, the rules' hints). */
  detail?: string | null;
  commit_id: string | null;
  /** head_ref_pushed and _force_pushed: the head the push moved (commit_id is the new one). */
  before?: string | undefined;
  /** referenced: the commit closes it by its words, and the path rule held it open: why. */
  held_open?: string | undefined;
  label?: { name: string; color?: string };
  assignee?: User;
  requested_reviewer?: User;
  /** Retiring an agent: the one whose work this hands back (assigned, unassigned, review_requested, review_request_removed, auto_merge_disabled). */
  handed_from?: User | undefined;
  /** Stopping an agent: whose merge this put down, and the login of who stopped it, null when it was revoked or retired (auto_merge_disabled, removed_from_merge_queue). */
  stopped?: { agent: User; by: string | null } | undefined;
  rename?: { from: string; to?: string };
  /** An issue file's moved (the column) or reordered (the rank): before and after. */
  from?: string | null;
  to?: string | null;
  /** A run of board moves and reorders drawn as one row (lib/entries.ts fileEntries). */
  run?: {
    from: string | null;
    to: string | null;
    moves: number;
    reordered: boolean;
  };
  milestone?: { number: number; title?: string };
  /** The other issue: a sub-issue, the parent, one that blocks this, or one this blocks. */
  related?: { number: number };
  /** The link's other issue is in another repository: the page says so, without naming it. */
  elsewhere?: boolean;
  /** issue_type_added, _changed and _removed: the type's name now, and before. */
  issue_type?: { name: string | null; from: string | null };
  state_reason?: string | null;
  /** closed by a merged pull request ("Fixes #n"): which one. */
  pull_request?: { number: number; url: string };
  /** merged: what of the base's rule the merger skipped (an admin's bypass); absent when nothing. */
  bypass?: Issues.Bypass;
  /** cross-referenced: the issue or pull request that named this one. */
  source?: {
    type: string;
    issue: {
      number: number;
      title: string;
      html_url: string;
      repository: { full_name: string };
      pull_request?: { url: string; merged_at?: string | null };
      state?: "open" | "closed";
      state_reason?: string | null;
      closed_at?: string | null;
    };
  };
}
export type WaitingOn = {
  kind: "author" | "reviewers" | "merger" | "nobody";
  logins: string[];
} | null;
/** Another branch or pull request changing some of a pull request's files (V3 overlap; …/pulls/:n/page). */
export interface PullOverlap {
  ref: string;
  branch: string | null;
  pull_request: { number: number; html_url: string } | null;
  /** Who pushed there last; null when no one by account. */
  agent: { login: string; type: string } | null;
  /** Absent in a stranger's answer (the gateway's auth/strangers.ts): whom an agent acts for is people's business. */
  on_behalf_of?: { login: string } | null | undefined;
  pushed_at: string;
  paths: string[];
}

export interface Pull {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string | null;
  /** The body's Markdown as HTML, from the page bundles (gateway bodies.ts); absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  labels: Label[];
  milestone: Milestone | null;
  assignees: User[];
  requested_reviewers: User[];
  /** `fork`: the head is in another repository, so its commits open through the pull (pullCommitPath). */
  head: {
    ref: string;
    sha: string;
    fork?: boolean | undefined;
    /** The fork holding it was deleted. */
    gone?: boolean | undefined;
  };
  base: { ref: string; sha: string | null };
  /** Why this repository has no copy of a fork's head, as a sentence: the pull request needs its fork. */
  head_not_copied?: string | null;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeable_state:
    | "clean"
    | "dirty"
    | "draft"
    | "blocked"
    | "behind"
    | "unstable"
    | "unknown";
  /** The head's checks, required ones first in `failing` (list items and GET pull). */
  checks?: {
    state: "failing" | "pending" | "passing";
    failing: { name: string; required: boolean; url: string | null }[];
  } | null;
  /** The base's CODEOWNERS as read for this change (GET pull; docs/api/pulls.md "Code owners"): `error` when it couldn't be. */
  code_owners?: { file: string | null; error?: string };
  /** What stands between it and its merge under the base's protection rule, in order (open pulls only). */
  merge_blockers?: Blocker[];
  /** Those of `merge_blockers` the viewer may skip, when nothing else is in their way: merging now bypasses the rule. */
  merge_bypass?: Blocker[];
  merged_at: string | null;
  merged_by: User | null;
  merge_commit_sha: string | null;
  comments: number;
  review_comments: number;
  commits: number | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  locked: boolean;
  review_state: "open" | "approved" | "rejected" | "merged" | "closed";
  revision: number;
  source: string;
  topic: string | null;
  merge_method: string | null;
  conflicts: string[] | null;
  waiting_on: WaitingOn;
  /** Per merge method, once the engine has checked (collab-engine). */
  mergeability?: Partial<
    Record<
      "merge" | "squash" | "rebase",
      { state: string; conflicts: string[] | null }
    >
  >;
  viewer?: Viewer;
  /** The base has a merge queue: merging is "Merge when ready" (docs/api/pulls.md "Merge queue"). */
  merge_queue_required?: boolean;
  /** Its entry in that queue, or null. */
  merge_queue_entry?: QueueEntry | null;
  /** GitHub's auto_merge: who turned it on, or null. On a queue base it means "joins when ready". */
  auto_merge?: { enabled_by: User; merge_method: string } | null;
  /** Provenance (docs/api/record.md "Provenance"; GET pull, not the list): the sessions of pushes to the
   * head branch since it opened, and the agents that pushed it, with whom each acts for. */
  provenance?: PullProvenance;
}
export interface SessionLink {
  url: string;
  via: "trailer" | "push" | "api" | "rebase" | "squash";
  pushed_by?: { login: string; id: number | null };
}
export interface PullProvenance {
  sessions: SessionLink[];
  agents: {
    login: string;
    id: number | null;
    /** Absent in a stranger's answer (the gateway's auth/strangers.ts). */
    on_behalf_of?: { login: string; id: number | null } | null | undefined;
  }[];
  truncated: boolean;
}
/** A commit's provenance: who pushed it, for whom, and the sessions that say why. */
export interface CommitProvenance {
  pushed_by: {
    login: string;
    id: number | null;
    type: "Bot" | "User";
    kind: "agent" | "user" | "admin";
  } | null;
  /** Absent in a stranger's answer (the gateway's auth/strangers.ts). */
  on_behalf_of?: { login: string; id: number | null } | null | undefined;
  sessions: SessionLink[];
  origin?: string;
}
/** An agent's owner as a row says it ("builder-7 for ines"), or undefined when it says nothing.
 * The built-in acceptance org owns every agent the battery makes: "for acceptance" tells no one anything. */
export const shownOwner = (
  owner: string | null | undefined,
): string | undefined =>
  owner === null || owner === undefined || owner === "acceptance"
    ? undefined
    : owner;
/** Whom each agent that pushed acts for, by login (from a pull's provenance; 0 calls). */
export const ownersOf = (p?: PullProvenance, users: User[] = []) =>
  new Map<string, string>(
    [
      ...users
        .filter(
          (u) =>
            u.type === "Bot" &&
            u.agent_owner !== undefined &&
            u.agent_owner !== null,
        )
        .map((u) => [u.login, u.agent_owner!.login] as [string, string]),
      ...(p?.agents ?? []).flatMap((a): [string, string][] =>
        a.on_behalf_of !== undefined && a.on_behalf_of !== null
          ? [[a.login, a.on_behalf_of.login]]
          : [],
      ),
    ].filter(([, o]) => shownOwner(o) !== undefined),
  );
export interface PullReview {
  id: number;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  body: string | null;
  /** The body's Markdown as HTML, from the page bundles (gateway bodies.ts); absent where it isn't rendered. */
  body_html?: string | undefined;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commit_id: string | null;
  submitted_at: string;
  /** The revision of the head it was given at; null for a head the pull never recorded. */
  revision: number | null;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
}
/** The viewer's pending review (…/pulls/:n/page `pending_review`): only they see it. */
export interface PendingReview {
  review: { id: number; body: string | null; commit_id: string | null };
  comments: ReviewComment[];
}
export interface ReviewComment {
  id: number;
  pull_request_review_id: number | null;
  diff_hunk: string;
  path: string;
  commit_id: string | null;
  original_commit_id: string | null;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  body: string;
  /** The body's Markdown as HTML, from the page bundles (gateway bodies.ts); absent where it isn't rendered. */
  body_html?: string | undefined;
  created_at: string;
  updated_at: string;
  in_reply_to_id?: number;
  start_line: number | null;
  line: number | null;
  original_line: number | null;
  side: "LEFT" | "RIGHT";
  subject_type: "line" | "file";
  reactions: Reactions;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
}
export interface PullCommit {
  sha: string;
  commit: {
    message: string;
    author: { name: string; email: string; date: string };
    committer: { name: string; email: string; date: string };
  };
  author: User | null;
  parents: { sha: string }[];
  provenance?: CommitProvenance;
}
export interface PullFile {
  filename: string;
  status:
    | "added"
    | "removed"
    | "modified"
    | "renamed"
    | "copied"
    | "changed"
    | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  /** githost's: why the diff budget left `patch` out (docs/api/repositories.md). */
  omitted?: "budget" | "large" | "binary" | "generated" | "whitespace";
  previous_filename?: string;
  /** With hl=1 (ours): per patch line, highlighting tokens or null (as compare's files[]). */
  hl?: (Array<[string, string]> | null)[];
}

export interface ListPage<T> {
  items: T[];
  page: number;
  next: number | null;
  prev: number | null;
  last: number;
  /** The list's size when the API says it (x-total-count, githost's addition). */
  total?: number;
}

type Query = Record<string, string | number | undefined | null>;
interface Wire {
  call: <T>(
    method: string,
    path: string,
    query?: Query,
    body?: unknown,
  ) => Promise<T>;
  list: <T>(path: string, query?: Query) => Promise<ListPage<T>>;
  repo: (r: string) => string;
  seg: (s: string) => string;
  error: (
    status: number,
    message: string,
    body: Record<string, unknown>,
  ) => Error;
}

/** One part of a page bundle (`…/issues/:n/page`, `…/pulls/:n/page`): a GET's status, body and Link. */
type Part = {
  status: number;
  body: unknown;
  link: string | null;
  /** x-total-count, when the part sent one (a newer gateway). */
  total?: number | null;
};

/** The client calls for issues and pull requests, merged into `api()`. */
export function collabApi({ call, list, repo, seg, error }: Wire) {
  const n = (x: number | string) => seg(String(x));
  // A bundle part as its own call would have answered: the body, or the error it would throw.
  const one = <T>(x: Part | undefined): T => {
    if (x === undefined || x.status >= 300) {
      const b = (
        typeof x?.body === "object" && x.body !== null ? x.body : {}
      ) as Record<string, unknown>;
      throw error(
        x?.status ?? 502,
        typeof b.message === "string" ? b.message : `HTTP ${x?.status ?? 502}`,
        b,
      );
    }
    return x.body as T;
  };
  const many = <T>(x: Part | undefined, page = 1): ListPage<T> => {
    // A part's body is whatever the gateway sent: a list part's may be null.
    const items = one<T[] | null>(x) ?? [];
    const rel = (r: string) => {
      const m = new RegExp(`<([^>]*)>; rel="${r}"`).exec(x?.link ?? "");
      const v =
        m !== null
          ? Number(new URL(m[1]!, "http://x").searchParams.get("page"))
          : NaN;
      return Number.isFinite(v) ? v : null;
    };
    return {
      items,
      page,
      next: rel("next"),
      prev: rel("prev"),
      last: rel("last") ?? page,
      ...(typeof x?.total === "number" ? { total: x.total } : {}),
    };
  };
  return {
    issues: (
      r: string,
      q: {
        state?: string;
        labels?: string;
        assignee?: string;
        milestone?: string;
        creator?: string;
        sort?: string;
        direction?: string;
        pulls?: "true" | "false";
        page?: number;
        per_page?: number;
      } = {},
    ) => list<Issue>(`${repo(r)}/issues`, q),
    issue: (r: string, i: number | string) =>
      call<Issue>("GET", `${repo(r)}/issues/${n(i)}`),
    /** An issue's or pull request's conversation in one call (one subrequest): the issue, and
     *  its timeline's window (lib/timeline.ts): its ends, and with `from` the slice Load more
     *  asked for. */
    issuePage: async (
      r: string,
      i: number | string,
      q: { from?: number | null } = {},
    ) => {
      const b = await call<Record<string, Part>>(
        "GET",
        `${repo(r)}/issues/${n(i)}/page`,
        q.from !== undefined && q.from !== null
          ? { timeline_from: q.from }
          : undefined,
      );
      return {
        issue: one<Issue>(b.issue),
        timeline: one<TimelineWindow>(b.timeline),
      };
    },
    /** The repository's labels, open milestones and assignees in one call, for the triage sidebar's
     *  menus; `q` narrows each on the server (a menu past its first page: MenuFilter). */
    triageLists: async (
      r: string,
      i: number | string,
      q: { labels?: string; milestones?: string; assignees?: string } = {},
    ) => {
      const b = await call<Record<string, Part>>(
        "GET",
        `${repo(r)}/issues/${n(i)}/lists`,
        {
          labels_q:
            q.labels !== undefined && q.labels !== "" ? q.labels : undefined,
          milestones_q:
            q.milestones !== undefined && q.milestones !== ""
              ? q.milestones
              : undefined,
          assignees_q:
            q.assignees !== undefined && q.assignees !== ""
              ? q.assignees
              : undefined,
        },
      );
      return {
        labels: many<Label>(b.labels),
        milestones: many<Milestone>(b.milestones),
        assignees: many<User>(b.assignees),
      };
    },
    createIssue: (
      r: string,
      b: {
        title: string;
        body?: string;
        labels?: string[];
        assignees?: string[];
        milestone?: number;
      },
    ) => call<Issue>("POST", `${repo(r)}/issues`, undefined, b),
    updateIssue: (
      r: string,
      i: number | string,
      b: {
        title?: string | undefined;
        body?: string | undefined;
        state?: "open" | "closed" | undefined;
        state_reason?: string | undefined;
        labels?: string[] | undefined;
        assignees?: string[] | undefined;
        milestone?: number | null | undefined;
      },
    ) => call<Issue>("PATCH", `${repo(r)}/issues/${n(i)}`, undefined, b),
    issueComments: (
      r: string,
      i: number | string,
      q: { page?: number; per_page?: number } = {},
    ) =>
      list<IssueComment>(`${repo(r)}/issues/${n(i)}/comments`, {
        per_page: 100,
        ...q,
      }),
    issueComment: (r: string, i: number | string, body: string) =>
      call<IssueComment>(
        "POST",
        `${repo(r)}/issues/${n(i)}/comments`,
        undefined,
        { body },
      ),
    issueEvents: (r: string, i: number | string) =>
      list<IssueEvent>(`${repo(r)}/issues/${n(i)}/events`, { per_page: 100 }),
    react: (
      r: string,
      target:
        | { issue: number | string }
        | { comment: number | string }
        | { reviewComment: number | string },
      content: ReactionContent,
    ) =>
      call<{ id: number }>(
        "POST",
        "issue" in target
          ? `${repo(r)}/issues/${n(target.issue)}/reactions`
          : "comment" in target
            ? `${repo(r)}/issues/comments/${n(target.comment)}/reactions`
            : `${repo(r)}/pulls/comments/${n(target.reviewComment)}/reactions`,
        undefined,
        { content },
      ),
    /** The first 100 labels; `q` (ours) narrows them by name on the server, past the first page. */
    labels: (r: string, q = "") =>
      list<Label>(`${repo(r)}/labels`, {
        per_page: 100,
        q: q !== "" ? q : undefined,
      }),
    milestones: (r: string, state = "open", q = "") =>
      list<Milestone>(`${repo(r)}/milestones`, {
        state,
        per_page: 100,
        q: q !== "" ? q : undefined,
      }),
    assignees: (r: string, q = "") =>
      list<User>(`${repo(r)}/assignees`, {
        per_page: 100,
        q: q !== "" ? q : undefined,
      }),

    pulls: (
      r: string,
      q: {
        state?: string;
        sort?: string;
        direction?: string;
        base?: string;
        head?: string;
        page?: number;
        per_page?: number;
      } = {},
    ) => list<Pull>(`${repo(r)}/pulls`, q),
    pull: (r: string, p: number | string) =>
      call<Pull>("GET", `${repo(r)}/pulls/${n(p)}`),
    /** The pull request page's own reads in one call (one subrequest): the pull (as GET pull), its reviews and review comments. */
    pullPage: async (r: string, p: number | string) => {
      const b = await call<Record<string, Part>>(
        "GET",
        `${repo(r)}/pulls/${n(p)}/page`,
      );
      // Ours (V3): other work changing this pull request's files; absent from an older gateway.
      const overlaps =
        b.overlaps?.status === 200 ? (b.overlaps.body as PullOverlap[]) : [];
      // The base's required checks with their sources; absent without checks:read or from an older gateway.
      const requiredChecks =
        b.required_checks?.status === 200
          ? (b.required_checks.body as RequiredCheck[])
          : [];
      return {
        pull: one<Pull>(b.pull),
        reviews: many<PullReview>(b.reviews),
        reviewComments: many<ReviewComment>(b.review_comments),
        // The viewer's draft, or null (absent from an older gateway).
        pending:
          b.pending_review?.status === 200
            ? (b.pending_review.body as PendingReview | null)
            : null,
        overlaps,
        requiredChecks,
      };
    },
    updatePull: (
      r: string,
      p: number | string,
      b: { title?: string; body?: string; state?: "open" | "closed" },
    ) => call<Pull>("PATCH", `${repo(r)}/pulls/${n(p)}`, undefined, b),
    pullCommits: (r: string, p: number | string, page = 1) =>
      list<PullCommit>(`${repo(r)}/pulls/${n(p)}/commits`, {
        per_page: 100,
        page,
      }),
    pullFiles: (
      r: string,
      p: number | string,
      q: { page?: number; hl?: 1 } = {},
    ) =>
      list<PullFile>(`${repo(r)}/pulls/${n(p)}/files`, { per_page: 100, ...q }),
    pullReviews: (r: string, p: number | string) =>
      list<PullReview>(`${repo(r)}/pulls/${n(p)}/reviews`, { per_page: 100 }),
    submitReview: (
      r: string,
      p: number | string,
      b: {
        event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
        body?: string;
        commit_id?: string;
      },
    ) =>
      call<PullReview>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/reviews`,
        undefined,
        b,
      ),
    /** Start your pending review with its first line comment (POST …/reviews without event). */
    startPending: (
      r: string,
      p: number | string,
      b: { comments: Record<string, unknown>[]; commit_id?: string },
    ) =>
      call<{ id: number }>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/reviews`,
        undefined,
        b,
      ),
    addPendingComment: (
      r: string,
      p: number | string,
      id: number | string,
      b: Record<string, unknown>,
    ) =>
      call<ReviewComment>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/reviews/${n(id)}/comments`,
        undefined,
        b,
      ),
    submitPending: (
      r: string,
      p: number | string,
      id: number | string,
      b: { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string },
    ) =>
      call<PullReview>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/reviews/${n(id)}/events`,
        undefined,
        b,
      ),
    deletePending: (r: string, p: number | string, id: number | string) =>
      call<unknown>("DELETE", `${repo(r)}/pulls/${n(p)}/reviews/${n(id)}`),
    /** A submitted review's body, changed by its author (GitHub's PUT …/reviews/:id). */
    editReview: (
      r: string,
      p: number | string,
      id: number | string,
      body: string,
    ) =>
      call<unknown>(
        "PUT",
        `${repo(r)}/pulls/${n(p)}/reviews/${n(id)}`,
        undefined,
        { body },
      ),
    editReviewComment: (r: string, id: number | string, body: string) =>
      call<ReviewComment>(
        "PATCH",
        `${repo(r)}/pulls/comments/${n(id)}`,
        undefined,
        { body },
      ),
    deleteReviewComment: (r: string, id: number | string) =>
      call<unknown>("DELETE", `${repo(r)}/pulls/comments/${n(id)}`),
    /** A page of a pull request's line comments, oldest first (100 a page). */
    reviewComments: (r: string, p: number | string, page = 1) =>
      list<ReviewComment>(`${repo(r)}/pulls/${n(p)}/comments`, {
        per_page: 100,
        page,
      }),
    reviewComment: (
      r: string,
      p: number | string,
      b: {
        body: string;
        path: string;
        line?: number;
        side?: "LEFT" | "RIGHT";
        start_line?: number;
        commit_id?: string;
        subject_type?: "line" | "file";
      },
    ) =>
      call<ReviewComment>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/comments`,
        undefined,
        b,
      ),
    replyReviewComment: (
      r: string,
      p: number | string,
      id: number | string,
      body: string,
    ) =>
      call<ReviewComment>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/comments/${n(id)}/replies`,
        undefined,
        { body },
      ),
    mergePull: (
      r: string,
      p: number | string,
      b: {
        merge_method: "merge" | "squash" | "rebase";
        commit_title?: string;
        commit_message?: string;
        sha?: string;
      },
    ) =>
      call<{
        sha: string;
        merged: boolean;
        message: string;
        merge_method?: string;
      }>("PUT", `${repo(r)}/pulls/${n(p)}/merge`, undefined, b),
    /** Ready for review (false) or back to a draft (true): PATCH pulls/:n's `draft`, githost's own. */
    setDraft: (r: string, p: number | string, draft: boolean) =>
      call<Pull>("PATCH", `${repo(r)}/pulls/${n(p)}`, undefined, { draft }),
    /** "Merge when ready" on a queue base: auto-merge, which joins the queue once it's ready. */
    mergeWhenReady: (r: string, p: number | string) =>
      call<Pull>("PUT", `${repo(r)}/pulls/${n(p)}/auto-merge`, undefined, {}),
    /** Into the queue now (enqueuePullRequest), or 422 with what keeps it out. */
    enqueue: (r: string, p: number | string, expected?: string) =>
      call<QueueEntry>(
        "PUT",
        `${repo(r)}/pulls/${n(p)}/queue`,
        undefined,
        expected !== undefined && expected !== ""
          ? { expected_head_sha: expected }
          : {},
      ),
    /** Out of the queue (an entry) or off auto-merge (still waiting to join). */
    dequeue: (r: string, p: number | string, queued: boolean) =>
      call<unknown>(
        "DELETE",
        `${repo(r)}/pulls/${n(p)}/${queued ? "queue" : "auto-merge"}`,
      ),
    /** A branch's merge queue, its entries in order (one subrequest). */
    mergeQueue: (r: string, branch: string) =>
      call<MergeQueue>("GET", `${repo(r)}/merge-queue`, { branch }),
    /** Apply the suggestion blocks of these review comments as one commit on the head (collab-engine). */
    applySuggestions: (
      r: string,
      p: number | string,
      ids: (number | string)[],
      commit_message?: string,
    ) =>
      call<{ sha: string; applied: number[]; revision: number }>(
        "POST",
        `${repo(r)}/pulls/${n(p)}/suggestions`,
        undefined,
        {
          comments: ids.map(Number),
          ...(commit_message !== undefined && commit_message !== ""
            ? { commit_message }
            : {}),
        },
      ),
  };
}

/** The identity kind of a v3 user, for IdentityMark / Who. */
export const kindOf = (
  u: User | null | undefined,
): Kind | "User" | "Bot" | "imported" | "unknown" =>
  u?.imported === true
    ? "imported"
    : u?.nobody === true
      ? "unknown"
      : u?.type === "Bot"
        ? "agent"
        : "user";
export const ms = (iso: string | null | undefined) =>
  iso !== null && iso !== undefined && iso !== "" ? Date.parse(iso) : 0;

export interface Can {
  ok: boolean;
  why: string;
}

/** One thing blocking a merge (the gateway's pulls/gate.ts). scope pull: blocks everyone; you: only the viewer. */
export interface Blocker {
  rule: string;
  reason: string;
  hint: string;
  scope: "pull" | "you";
}

/** The required checks a checks blocker names (its hint reads "… at <sha7>: a, b; fix and push"). */
export function blockerChecks(b: Blocker): string[] {
  const names = /^[^:]*: ([^;]+)/.exec(b.hint)?.[1];
  return names !== undefined
    ? names
        .split(", ")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];
}

/**
 * The author's move, said as what stands in the way: conflicts with the base first (nothing else can
 * be settled until the branch is updated), else review comments to address. Failing required checks
 * name themselves where they're shown.
 */
export const authorMove = (author: string, base: string, conflict: boolean) =>
  conflict
    ? `${author} needs to update the branch with ${base}`
    : `${author} is addressing review comments`;

/**
 * The branch a pull request comes from, or undefined when it has none: one opened by a push to
 * refs/for/<base> lives only at refs/pull/<n>/head, an address, not a branch anyone named.
 */
export const headBranch = (p: { number: number; head: { ref: string } }) =>
  p.head.ref === `pull/${p.number}/head` ? undefined : p.head.ref;

/** Required checks fail at the head: the author's move, whatever the reviews say. */
export const checksFailing = (p: { merge_blockers?: Blocker[] | undefined }) =>
  p.merge_blockers?.some(
    (b) => b.rule === "required_status_checks" && b.reason === "checks failing",
  ) === true;
export type Abilities = Record<Ability, Can>;

const yes: Can = { ok: true, why: "" };
const no = (why: string): Can => ({ ok: false, why });

/**
 * What the signed-in viewer may do on an issue or pull request, and why not. Uses the API's
 * `viewer` block when it is there (its hint, else today's wording for the same refusal); without
 * it, today's rules from the repository role (docs/api/pulls.md, "Who may do what").
 */
export function abilities(
  me: Me | null,
  repo: Pick<RepoDetail, "role" | "protected"> & {
    archived?: boolean | undefined;
  },
  item: Issue | Pull,
): Abilities {
  if (me === null) return SIGNED_OUT;
  if (repo.archived === true) return ARCHIVED;
  const rules = roleRules(me, repo, item);
  const v = item.viewer;
  if (v === undefined) return rules;
  const out = {} as Abilities;
  for (const k of Object.keys(rules) as Ability[]) {
    // repo read the page without the viewer's account (their sign-in's grant doesn't reach this
    // part of the repository) and so says "You're not signed in": they are, so say what's true.
    const r = signedInAs(me, v.reasons?.[k]);
    out[k] =
      v[k] === true
        ? yes
        : no(
            // Where the role rule refuses too, its words, as the page has always said them
            // ("Only people with write access can set labels…"); repo's hint only for a refusal
            // the rule doesn't foresee.
            !rules[k].ok
              ? rules[k].why
              : r?.hint !== undefined && r.hint !== ""
                ? sentence(r.hint)
                : r !== undefined && r.reason !== ""
                  ? sentence(r.reason)
                  : "You can't do this here.",
          );
  }
  return out;
}

/** repo's word for a read made without an account, for a viewer who is signed in. */
const NOT_SIGNED_IN = "You're not signed in.";
/** A refusal as it is for `me`: signed in, a refusal for being signed out is their access's. */
type Refusal = { reason: string; hint?: string };
function signedInAs(me: Me, r: Refusal | undefined): Refusal | undefined {
  return r === undefined || r.reason !== NOT_SIGNED_IN
    ? r
    : { reason: `Your access as ${me.name} doesn't include this here.` };
}

/** Signed out (a public repository's page): reading only, and every action says sign in first. */
const SIGNED_OUT: Abilities = {
  can_comment: no("Sign in to comment."),
  can_edit: no("Sign in to edit."),
  can_close: no("Sign in to close or reopen."),
  can_label: no("Sign in to set labels, assignees and the milestone."),
  can_review: no("Sign in to review."),
  can_merge: no("Sign in to merge."),
  can_apply_suggestion: no("Sign in to apply suggestions."),
};

/** An archived repository (GitHub's): read-only for everyone, said once on every control. */
const READ_ONLY = "This repository is archived, so it's read-only.";
const ARCHIVED: Abilities = {
  can_comment: no(READ_ONLY),
  can_edit: no(READ_ONLY),
  can_close: no(READ_ONLY),
  can_label: no(READ_ONLY),
  can_review: no(READ_ONLY),
  can_merge: no(READ_ONLY),
  can_apply_suggestion: no(READ_ONLY),
};

function roleRules(
  me: Me | null,
  repo: Pick<RepoDetail, "role" | "protected">,
  item: Issue | Pull,
): Abilities {
  const pull = "review_state" in item ? item : null;
  const admin =
    me !== null && (me.admin || me.kind === "admin" || repo.role === "admin");
  const writer = admin || repo.role === "writer";
  const author = me !== null && me.name === item.user.login;
  const merged = pull?.merged ?? false;
  const closed = item.state === "closed";
  const comment =
    item.locked && !writer
      ? no(
          "The conversation is locked; only people with write access can comment.",
        )
      : yes;
  const edit =
    author || writer
      ? yes
      : no("Only the author and people with write access can edit this.");
  const close = merged
    ? no("It's merged.")
    : author || writer
      ? yes
      : no(
          "Only the author and people with triage access can close or reopen this.",
        );
  const label = writer
    ? yes
    : no(
        "Only people with triage access can set labels, assignees and the milestone.",
      );
  let review: Can = yes;
  if (pull === null) review = no("Not a pull request.");
  else if (merged) review = no("It's merged.");
  else if (closed) review = no("It's closed. Reopen it to review.");
  else if (author)
    review = no(
      "You opened it: authors can't approve or request changes on their own pull request.",
    );
  else if (!writer)
    review = no(
      "Only people with write access to the base branch can approve or request changes.",
    );
  // What the base's rule asks for is repo's to say (its reasons, in `viewer`), never guessed here.
  let merge: Can = yes;
  if (pull !== null) {
    if (merged) merge = no("It's merged.");
    else if (closed) merge = no("It's closed. Reopen it to merge.");
    else if (pull.draft)
      merge = no("It's a draft. Mark it ready for review first.");
    else if (!writer)
      merge = no(
        `Only people with write access to ${pull.base.ref} can merge.`,
      );
    else if (pull.mergeable === false)
      merge = no(
        `It has conflicts with ${pull.base.ref}; the branch needs a rebase onto it.`,
      );
  } else merge = no("Not a pull request.");
  const base = () => ({
    can_comment: comment,
    can_edit: edit,
    can_close: close,
    can_label: label,
    can_review: review,
    can_merge: merge,
  });
  const apply =
    pull !== null && !merged && !closed && (author || writer)
      ? yes
      : no(
          pull !== null
            ? "Only the author and people with write access can apply suggestions to an open pull request."
            : "Not a pull request.",
        );
  // Applying needs collab-engine's /suggestions route, which ships with per-method `mergeability`.
  if (pull !== null && apply.ok && pull.mergeability === undefined)
    return {
      ...base(),
      can_apply_suggestion: no(
        "Applying suggestions isn't available on this host yet: copy the change by hand.",
      ),
    };
  return { ...base(), can_apply_suggestion: apply };
}

/** Whether one of the repository's protection rules covers `branch` (its short name). */
export const branchProtected = (
  repo: Pick<RepoDetail, "protected">,
  branch: string,
): boolean =>
  repo.protected.some(
    (p) => p === branch || p === `refs/heads/${branch}` || globMatch(p, branch),
  );

function globMatch(pattern: string, ref: string): boolean {
  const p = pattern.replace(/^refs\/heads\//, "");
  if (!p.includes("*")) return false;
  const re = new RegExp(
    `^${p
      .split("*")
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return re.test(ref);
}

const sentence = (s: string) => {
  const t = s.charAt(0).toUpperCase() + s.slice(1);
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** "builder" / "builder and critic" / "builder, critic and ada". */
export function names(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

const conflictAt = (p: Pull) =>
  `${p.head.sha.slice(0, 8)} conflicts with \`${p.base.ref}\``;

/** The comment "Ask … to rebase" posts. It names the head it's about, so a later push can be asked again. */
export const rebaseNote = (p: Pull) =>
  `${conflictAt(p)}${(p.conflicts ?? []).length > 0 ? ` in ${(p.conflicts ?? []).join(", ")}` : ""}. Please rebase onto \`${p.base.ref}\` and push.`;

/** The viewer's latest request to rebase the head as it stands; null when they haven't asked since its last push. */
export function askedToRebase(
  p: Pull,
  comments: readonly IssueComment[],
  me: string | undefined,
): { at: number; id: number | string } | null {
  if (me === undefined) return null;
  const c = comments.findLast(
    (x) => x.user.login === me && x.body.startsWith(conflictAt(p)),
  );
  return c === undefined ? null : { at: ms(c.created_at), id: c.id };
}
