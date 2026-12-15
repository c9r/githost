// The REST JSON /api/graphql's resolvers read (resolvers.ts), declared. A Dispatcher answer is
// `unknown` until one of the readers below takes it, once, where it arrives: each reads only the
// fields the resolvers use, and a field that is absent or of another type reads as null (as
// `?? default` treated it before; a flag reads as false unless it is `true`). The few fields a node can't exist without (a conversation's
// number, a pull's head and base, a queue entry's pull number) throw when missing: the route
// handlers always send them.

/** A JSON object whose fields are still unchecked. */
export type Obj = { readonly [k: string]: unknown };

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
export const obj = (v: unknown): Obj | null => (isObj(v) ? v : null);
export const str = (v: unknown): string | null =>
  typeof v === "string" ? v : null;
export const num = (v: unknown): number | null =>
  typeof v === "number" ? v : null;
/** A list's items, each read by `f`; anything but an array reads as none. */
export const list = <T>(v: unknown, f: (x: unknown) => T): T[] =>
  Array.isArray(v) ? v.map((x: unknown) => f(x)) : [];
/** A REST error body's `message` (unchecked: callers decide what a non-string means). */
export const messageOf = (body: unknown): unknown =>
  isObj(body) ? body.message : undefined;

function need<T>(v: T | null, what: string): T {
  if (v === null) throw new Error(`graphql: the REST answer has no ${what}`);
  return v;
}

/** A REST user (or organization) object; null without a login. */
export interface UserJson {
  login: string;
  id?: number | null;
  node_id?: string | null;
  type?: string | null;
  name?: string | null;
  html_url?: string | null;
  avatar_url?: string | null;
  /** Ours, on a Bot: who it acts for ({login, type}), as the REST answer kept it. */
  agent_owner?: { login: string; type: string | null } | null;
}
export function userJson(v: unknown): UserJson | null {
  const o = obj(v);
  if (o === null) return null;
  const login = str(o.login);
  if (login === null || login === "") return null;
  const owner = obj(o.agent_owner);
  const ownerLogin = str(owner?.login);
  return {
    agent_owner:
      ownerLogin === null || ownerLogin === ""
        ? null
        : { login: ownerLogin, type: str(owner?.type) },
    login,
    id: num(o.id),
    node_id: str(o.node_id),
    type: str(o.type),
    name: str(o.name),
    html_url: str(o.html_url),
    avatar_url: str(o.avatar_url),
  };
}

/** A REST repository object (POST /user/repos, a pull's head.repo, GET …/repos/:o/:r). */
export interface RepoJson {
  id: number | null;
  full_name: string | null;
  name: string | null;
  owner: UserJson | null;
  visibility: string | null;
  private: boolean;
  role_name: string | null;
  description: string | null;
  default_branch: string | null;
  created_at: string | null;
  updated_at: string | null;
  pushed_at: string | null;
}
export function repoJson(v: unknown): RepoJson {
  const o = obj(v);
  return {
    id: num(o?.id),
    full_name: str(o?.full_name),
    name: str(o?.name),
    owner: userJson(o?.owner),
    visibility: str(o?.visibility),
    private: o?.private === true,
    role_name: str(o?.role_name),
    description: str(o?.description),
    default_branch: str(o?.default_branch),
    created_at: str(o?.created_at),
    updated_at: str(o?.updated_at),
    pushed_at: str(o?.pushed_at),
  };
}

export interface LabelJson {
  name: string | null;
  description: string | null;
  color: string | null;
}
export function labelJson(v: unknown): LabelJson {
  const o = obj(v);
  return {
    name: str(o?.name),
    description: str(o?.description),
    color: str(o?.color),
  };
}

export interface MilestoneJson {
  number: number | null;
  title: string | null;
  description: string | null;
  due_on: string | null;
  state: string | null;
  html_url: string | null;
}
export function milestoneJson(v: unknown): MilestoneJson | null {
  const o = obj(v);
  if (o === null) return null;
  return {
    number: num(o.number),
    title: str(o.title),
    description: str(o.description),
    due_on: str(o.due_on),
    state: str(o.state),
    html_url: str(o.html_url),
  };
}

/** The issue-level fields an issue's and a pull's JSON share (the same names). */
export interface ConversationJson {
  number: number;
  id: number | null;
  title: string | null;
  body: string | null;
  html_url: string | null;
  state: string | null;
  state_reason: string | null;
  closed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  user: UserJson | null;
  author_association: string | null;
  locked: boolean;
  milestone: MilestoneJson | null;
  assignees: (UserJson | null)[];
  labels: LabelJson[];
  reactions: Obj | null;
  /** The comment count. */
  comments: number | null;
  /** On an issue's JSON, the mark of a pull request (and when it merged). */
  pull_request: { merged_at: string | null } | null;
  merged: boolean;
  merged_at: string | null;
}
export function conversationJson(v: unknown): ConversationJson {
  const o = obj(v);
  const pr = obj(o?.pull_request);
  return {
    number: need(num(o?.number), "number"),
    id: num(o?.id),
    title: str(o?.title),
    body: str(o?.body),
    html_url: str(o?.html_url),
    state: str(o?.state),
    state_reason: str(o?.state_reason),
    closed_at: str(o?.closed_at),
    created_at: str(o?.created_at),
    updated_at: str(o?.updated_at),
    user: userJson(o?.user),
    author_association: str(o?.author_association),
    locked: o?.locked === true,
    milestone: milestoneJson(o?.milestone),
    assignees: list(o?.assignees, userJson),
    labels: list(o?.labels, labelJson),
    reactions: obj(o?.reactions),
    comments: num(o?.comments),
    pull_request: pr !== null ? { merged_at: str(pr.merged_at) } : null,
    merged: o?.merged === true,
    merged_at: str(o?.merged_at),
  };
}

export interface TeamJson {
  id: number | null;
  slug: string | null;
  name: string | null;
}
function teamJson(v: unknown): TeamJson {
  const o = obj(v);
  return { id: num(o?.id), slug: str(o?.slug), name: str(o?.name) };
}

export interface AutoMergeJson {
  commit_message: string | null;
  commit_title: string | null;
  merge_method: string | null;
  enabled_at: string | null;
  enabled_by: UserJson | null;
}

/** A merge queue entry (pulls/shape.ts queueEntryJson). */
export interface QueueEntryJson {
  pull_number: number;
  position: number | null;
  state: string | null;
  enqueued_at: string | null;
  enqueuer: UserJson | null;
  jump: boolean;
  solo: boolean;
  merge_group: { head_sha: string | null; base_sha: string | null } | null;
  base_ref: string | null;
}
export function queueEntryJson(v: unknown): QueueEntryJson {
  const o = obj(v);
  const g = obj(o?.merge_group);
  return {
    pull_number: need(num(o?.pull_number), "pull_number"),
    position: num(o?.position),
    state: str(o?.state),
    enqueued_at: str(o?.enqueued_at),
    enqueuer: userJson(o?.enqueuer),
    jump: o?.jump === true,
    solo: o?.solo === true,
    merge_group:
      g !== null
        ? { head_sha: str(g.head_sha), base_sha: str(g.base_sha) }
        : null,
    base_ref: str(o?.base_ref),
  };
}

/** A pull's branch end. */
export interface PullEndJson<R> {
  ref: string;
  sha: string;
  repo: R | null;
}

/** A REST pull request object: the issue-level fields and the pull's own. */
export interface PullJson extends ConversationJson {
  draft: boolean;
  maintainer_can_modify: boolean;
  base: PullEndJson<{ full_name: string | null }>;
  head: PullEndJson<RepoJson> & { user: UserJson | null };
  auto_merge: AutoMergeJson | null;
  mergeable: boolean | null;
  mergeable_state: string | null;
  merge_queue_entry: QueueEntryJson | null;
  merge_queue_required: boolean;
  merged_by: UserJson | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  /** The commit count. */
  commits: number | null;
  requested_reviewers: (UserJson | null)[];
  requested_teams: TeamJson[];
}
export function pullJson(v: unknown): PullJson {
  const o = obj(v);
  const base = obj(o?.base);
  const head = obj(o?.head);
  const baseRepo = obj(base?.repo);
  const headRepo = obj(head?.repo);
  const am = obj(o?.auto_merge);
  const qe = obj(o?.merge_queue_entry);
  const m = o?.mergeable;
  return {
    ...conversationJson(o),
    draft: o?.draft === true,
    maintainer_can_modify: o?.maintainer_can_modify === true,
    base: {
      ref: need(str(base?.ref), "base.ref"),
      sha: need(str(base?.sha), "base.sha"),
      repo: baseRepo !== null ? { full_name: str(baseRepo.full_name) } : null,
    },
    head: {
      ref: need(str(head?.ref), "head.ref"),
      sha: need(str(head?.sha), "head.sha"),
      repo: headRepo !== null ? repoJson(headRepo) : null,
      user: userJson(head?.user),
    },
    auto_merge:
      am !== null
        ? {
            commit_message: str(am.commit_message),
            commit_title: str(am.commit_title),
            merge_method: str(am.merge_method),
            enabled_at: str(am.enabled_at),
            enabled_by: userJson(am.enabled_by),
          }
        : null,
    mergeable: typeof m === "boolean" ? m : null,
    mergeable_state: str(o?.mergeable_state),
    merged_by: userJson(o?.merged_by),
    merge_queue_entry: qe !== null ? queueEntryJson(qe) : null,
    merge_queue_required: o?.merge_queue_required === true,
    additions: num(o?.additions),
    deletions: num(o?.deletions),
    changed_files: num(o?.changed_files),
    commits: num(o?.commits),
    requested_reviewers: list(o?.requested_reviewers, userJson),
    requested_teams: list(o?.requested_teams, teamJson),
  };
}

export interface CommentJson {
  id: number | null;
  user: UserJson | null;
  author_association: string | null;
  body: string | null;
  created_at: string | null;
  updated_at: string | null;
  reactions: Obj | null;
  html_url: string | null;
}
export function commentJson(v: unknown): CommentJson {
  const o = obj(v);
  return {
    id: num(o?.id),
    user: userJson(o?.user),
    author_association: str(o?.author_association),
    body: str(o?.body),
    created_at: str(o?.created_at),
    updated_at: str(o?.updated_at),
    reactions: obj(o?.reactions),
    html_url: str(o?.html_url),
  };
}

export interface ReviewJson {
  id: number | null;
  user: UserJson | null;
  author_association: string | null;
  body: string | null;
  state: string | null;
  submitted_at: string | null;
  created_at: string | null;
  commit_id: string | null;
  reactions: Obj | null;
  html_url: string | null;
  /** Ours: who delegated the decision this review answered, in order. */
  delegated_by: UserJson[];
}
export function reviewJson(v: unknown): ReviewJson {
  const o = obj(v);
  return {
    id: num(o?.id),
    user: userJson(o?.user),
    author_association: str(o?.author_association),
    body: str(o?.body),
    state: str(o?.state),
    submitted_at: str(o?.submitted_at),
    created_at: str(o?.created_at),
    commit_id: str(o?.commit_id),
    reactions: obj(o?.reactions),
    html_url: str(o?.html_url),
    delegated_by: list(o?.delegated_by, userJson).filter(
      (u): u is UserJson => u !== null,
    ),
  };
}

export interface CheckRunJson {
  id: number | null;
  name: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  details_url: string | null;
  html_url: string | null;
  check_suite: { id: number | null } | null;
  workflow_run_id: number | null;
  workflow_name: string | null;
  event: string | null;
}
export function checkRunJson(v: unknown): CheckRunJson {
  const o = obj(v);
  const suite = obj(o?.check_suite);
  return {
    id: num(o?.id),
    name: str(o?.name),
    status: str(o?.status),
    conclusion: str(o?.conclusion),
    started_at: str(o?.started_at),
    completed_at: str(o?.completed_at),
    details_url: str(o?.details_url),
    html_url: str(o?.html_url),
    check_suite: suite !== null ? { id: num(suite.id) } : null,
    workflow_run_id: num(o?.workflow_run_id),
    workflow_name: str(o?.workflow_name),
    event: str(o?.event),
  };
}

export interface StatusJson {
  id: number | null;
  context: string | null;
  state: string | null;
  target_url: string | null;
  description: string | null;
  created_at: string | null;
}
export function statusJson(v: unknown): StatusJson {
  const o = obj(v);
  return {
    id: num(o?.id),
    context: str(o?.context),
    state: str(o?.state),
    target_url: str(o?.target_url),
    description: str(o?.description),
    created_at: str(o?.created_at),
  };
}

/** GET …/merge-queue: the branch's configuration and entries. */
export interface MergeQueueJson {
  configuration: {
    check_response_timeout_minutes: number | null;
    max_entries_to_build: number | null;
    max_entries_to_merge: number | null;
    merge_method: string | null;
    grouping_strategy: string | null;
    min_entries_to_merge: number | null;
    min_entries_to_merge_wait_minutes: number | null;
  } | null;
  entries: QueueEntryJson[];
}
export function mergeQueueJson(v: unknown): MergeQueueJson {
  const o = obj(v);
  const c = obj(o?.configuration);
  return {
    configuration:
      c !== null
        ? {
            check_response_timeout_minutes: num(
              c.check_response_timeout_minutes,
            ),
            max_entries_to_build: num(c.max_entries_to_build),
            max_entries_to_merge: num(c.max_entries_to_merge),
            merge_method: str(c.merge_method),
            grouping_strategy: str(c.grouping_strategy),
            min_entries_to_merge: num(c.min_entries_to_merge),
            min_entries_to_merge_wait_minutes: num(
              c.min_entries_to_merge_wait_minutes,
            ),
          }
        : null,
    entries: list(o?.entries, queueEntryJson),
  };
}

/**
 * GET …/pulls/:n/view (pulls/routes.ts), its `pull` part already checked: the pull, its first
 * reviews and comments (and the last ones), its head's checks and its base's required contexts.
 */
export interface PullView {
  pull: PullJson;
  reviews: ReviewJson[];
  /** Each reviewer's latest review that isn't a comment, over all the reviews. */
  latestReviews: ReviewJson[];
  /** The reviews page's Link header ("" without one). */
  reviewsLink: string;
  /** The first comments, or null when the view has none to give. */
  comments: CommentJson[] | null;
  /** The last comments and the offset of the first of them. */
  commentsLast: { offset: number; body: CommentJson[] } | null;
  /** The head's latest check runs; null (with `statuses`) without checks:read. */
  checkRuns: CheckRunJson[] | null;
  statuses: StatusJson[] | null;
  /** The base's required contexts. */
  requiredChecks: string[];
  /** The head's rollup (GET …/commits/:sha/rollup); null without checks:read. */
  rollup: RollupJson | null;
}

/**
 * A commit's checks rolled up (GET …/commits/:sha/rollup, ours): counts by state over every latest
 * check run and status, and a page of contexts from `offset` (check runs, then statuses).
 */
export interface RollupJson {
  checkRunsTotal: number;
  statusesTotal: number;
  checkCounts: { status: string; conclusion: string | null; count: number }[];
  statusCounts: { state: string; count: number }[];
  offset: number;
  checkRuns: CheckRunJson[];
  statuses: StatusJson[];
}
export function rollupJson(v: unknown): RollupJson | null {
  const o = obj(v);
  if (o === null) return null;
  return {
    checkRunsTotal: num(o.check_runs_total) ?? 0,
    statusesTotal: num(o.statuses_total) ?? 0,
    checkCounts: list(o.check_counts, (x) => {
      const c = obj(x);
      return {
        status: str(c?.status) ?? "",
        conclusion: str(c?.conclusion),
        count: num(c?.count) ?? 0,
      };
    }),
    statusCounts: list(o.status_counts, (x) => {
      const c = obj(x);
      return { state: str(c?.state) ?? "", count: num(c?.count) ?? 0 };
    }),
    offset: num(o.offset) ?? 0,
    checkRuns: list(o.check_runs, checkRunJson),
    statuses: list(o.statuses, statusJson),
  };
}
export function pullView(v: Obj, pull: PullJson): PullView {
  const reviews = obj(v.reviews);
  const comments = obj(v.comments);
  const last = obj(v.comments_last);
  const runs = obj(v.check_runs);
  const status = obj(v.status);
  return {
    pull,
    reviews: list(reviews?.body, reviewJson),
    latestReviews: list(v.latest_reviews, reviewJson),
    reviewsLink: str(reviews?.link) ?? "",
    comments: Array.isArray(comments?.body)
      ? list(comments.body, commentJson)
      : null,
    commentsLast:
      last !== null && Array.isArray(last.body)
        ? { offset: num(last.offset) ?? 0, body: list(last.body, commentJson) }
        : null,
    checkRuns: runs !== null ? list(runs.check_runs, checkRunJson) : null,
    statuses: status !== null ? list(status.statuses, statusJson) : null,
    requiredChecks: list(v.required_checks, (x) => str(obj(x)?.context)).filter(
      (c): c is string => c !== null,
    ),
    rollup: rollupJson(v.rollup),
  };
}
