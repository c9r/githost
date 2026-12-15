// Typed client for the gateway's JSON API (docs/API.md). The UI reads and writes only through
// this. On the server it goes through the API service binding with the signed-in person's
// session as a bearer token; in the browser (islands) it uses same-origin fetch and the cookie.
import { exactly, paged, type Paged } from "./paging";
import { BOOKMARK_HEADER, type Bookmarks } from "./bookmark";
import type { Budget } from "../../../gateway/src/budget-count";
import type { Env } from "../cloudflare";
import type { SubjectPage } from "../../../gateway/src/conversations/model";
import {
  collabApi,
  type CommitProvenance,
  type ListPage,
  type Pull,
} from "./collab";
import type {
  Board,
  RecordProject,
  ColumnChange,
  ColumnColor,
  DecisionPage,
  FileConversation,
  Record as RecordSummary,
} from "./record";

export type Kind = "agent" | "user" | "admin";
export type Role = "reader" | "writer" | "admin";

export interface Me {
  name: string;
  kind: Kind;
  admin: boolean;
  /** Present on a host with plans: the Plan settings page exists. */
  plans?: boolean;
  /** Present where Stripe billing is configured too: plans can be bought (docs/api/billing.md "Billing"). */
  billing?: boolean;
}
export interface Session {
  session: string;
  expiresAt: number;
  me: Me;
}
/** A watch: hear when someone else changes these paths on this branch (docs/api/record.md "Watches"). */
/** A device that takes pushes (GET /api/v3/user/push/devices; docs/api/push.md). */
export interface PushDevice {
  id: string;
  name: string;
  channel: string;
  push_service: string;
  quiet_hours: { start: string; end: string; time_zone: string } | null;
  created_at: string;
  last_used_at: string | null;
}

/** Something muted (GET /api/v3/user/mutes): a subject (its thread key) or a repository. */
export interface Mute {
  kind: "thread" | "repo";
  target: string;
  repository: string;
  label: string;
  created_at: string;
}

/** Whether this instance pushes, and the key a browser subscribes with. */
export interface PushInfo {
  enabled: boolean;
  application_server_key: string | null;
  max_devices: number;
}

export interface Watch {
  id: string;
  repository: { full_name: string };
  paths: string[];
  /** The branch it follows, as given; null: the default branch, whichever it is. */
  ref: string | null;
  branch: string | null;
  created_at: string;
  updated_at: string;
  /** When its thread last turned unread; only in the viewer's list of every watch. */
  last_rang_at?: string | null;
}
/** Sign-in (gateway src/signin/api.ts). */
export interface SignInInfo {
  name?: string;
  join?: JoinMode;
  providers: { id: string; name: string }[];
  claim: boolean;
  plans?: PublicPlan[] | null;
}
/** A plan as the public front page shows it (gateway src/plans/plans-public.ts). */
export interface PublicPlan {
  id: string;
  label: string;
  price: string | null;
  description: string | null;
  limits: {
    ciMinutes?: number;
    storage?: number;
    repositories?: number;
    agents?: number;
  };
}
export interface LinkedIdentity {
  provider: string;
  providerName: string;
  enabled: boolean;
  subject: string;
  email: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}
export type JoinMode = "open" | "domains" | "invite";
export interface SignInInvite {
  email: string;
  invitedBy: string;
  createdAt: number;
  usedBy: string | null;
  usedAt: number | null;
}
export interface SignInSettings {
  name: string;
  join: JoinMode;
  domains: string[];
  verifiedEmail: boolean;
  claimed: { login: string; at: number } | null;
  invites: SignInInvite[];
  providers: { id: string; name: string }[];
}

export interface RepoSummary {
  name: string;
  role: Role;
  defaultBranch: string | null;
  createdAt: number;
  updatedAt: number | null;
  lastPush: { agent: string; ref: string; at: number } | null;
  /** Refs, not counting review refs. */
  refs: number;
  /** Reviews open or approved. */
  openReviews: number;
}
export interface Grant {
  name: string;
  kind: Kind;
  role: Role;
  refs: string[] | null;
}
/** A decision put to someone (docs/api/record.md "Delegation"); only what the UI reads. */
export type Decision = {
  id: number;
  kind: "review" | "merge" | "run_approval";
  state: string;
  subject: { type: string; number?: number } | null;
  viewer?: {
    approve: { allowed: boolean; counts?: boolean };
    feedback: { allowed: boolean };
    delegate: {
      allowed: boolean;
      asker?: { login: string } | null;
      suggested?: { login: string }[];
    };
    take_back?: { allowed: boolean };
  };
};

/** A decision file whose `for:` names the viewer (GET /api/user/decisions); `page` is its page's URL. */
export type AskedDecision = {
  repo: string;
  path: string;
  page: string;
  project: string;
  title: string;
  for: string[];
  asked_by: {
    login: string | null;
    name: string;
    at: string;
    pushed_by: string | null;
  } | null;
  recommend: string | null;
  options: string[];
  updated: string;
};
export type AskedDecisions = { items: AskedDecision[]; total: number };

/** GitHub's repository permissions for the viewer (platform; optional until it ships). */
export interface RepoPermissions {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
}
export interface RepoDetail {
  /** Has `.githost/config` on the default branch, so a record (the Record tab). Absent until the platform sends it. */
  record?: boolean;
  /** What the viewer may do (platform adds it; until then lib/can.ts falls back to role). */
  permissions?: RepoPermissions;
  name: string;
  /** The repository's own description, or null when it has none. */
  description?: string | null;
  /** `owner/name`, and the owning account (`acceptance` for acceptance repositories). */
  full_name?: string;
  owner?: string;
  visibility: "private" | "public";
  /** The repository's stored id: what a read marker names it by, so a rename keeps it. */
  id?: number;
  url: string;
  role: Role;
  defaultBranch: string | null;
  createdAt: number;
  protected: string[];
  /** The repository's direct grants; null when they're hidden from the viewer (someone reading only
   *  because it's public: githost-product, 2026-12-12). [] means no one is added directly. */
  grants: Grant[] | null;
  /** Plans: the owner's warnings (past 80% of storage or CI minutes), for administrators only. */
  plan_warnings?: {
    code: "storage_warning" | "ci_minutes_warning";
    level: number;
    plan: string;
    included: number;
    refused_at: number;
    message: string;
  }[];
  /** Where the owner's plan is shown, with plan_warnings. */
  plan_page?: string;
}
export interface Ref {
  name: string;
  oid: string;
  peeled: string | null;
  protected: boolean;
  /** Whether the viewer may push to this ref directly (platform; optional until it ships). */
  viewerCanPush?: boolean;
  /** On a branch: the pull request (open, closed or merged) whose head is this branch's tip. */
  pull?: number;
}
/** A bounded list of a repository's refs (api.refs) and how many branches and tags there are. */
export interface RefList {
  items: Ref[];
  branches: number;
  tags: number;
}
export interface LogEntry {
  seq: number;
  agent: string;
  kind: Kind;
  ref: string;
  old: string;
  new: string;
  at: number;
  /** `pull_request`: a pull request's head moved (`ref` is refs/pull/<n>/head, `pull_request` its number). */
  reason:
    | "push"
    | "merge"
    | "pull_request"
    | "review"
    | "release"
    | "fork"
    | "suggestion"
    | "bypass"
    | "restore"
    | "expired";
  pull_request?: number;
  /** The kept tip this update made of its old tip (a force push or deletion), while it's kept
   *  (docs/api/archived-refs.md); null or absent otherwise. */
  archived?: string | null;
  /** Whom the agent acted for (provenance), or null. */
  on_behalf_of?: { login: string; id: number | null } | null;
}
/** A kept tip (`GET /api/v3/repos/{o}/{r}/archived-refs`, docs/api/archived-refs.md). */
export interface ArchivedRef {
  /** refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n] */
  name: string;
  ref: string;
  sha: string;
  archived_at: string;
  expires_at: string;
  /** Who made the update that replaced it, from its ref log row. */
  archived_by?: {
    login: string;
    type: "User" | "Bot";
    agent_owner?: { login: string } | null;
  } | null;
  reason?: "force_push" | "deletion" | "restore";
}
/** A page of kept tips, and the `before` cursor of the next page (from the Link header), or null. */
export interface ArchivedRefs {
  items: ArchivedRef[];
  next: string | null;
}
export interface Signature {
  name: string;
  email: string;
  at: number;
}
/** GET …/tree/commits: each entry's last commit, by name; the commits each named once. */
export interface TreeCommits {
  ref: string;
  commit: string;
  entries: Record<string, string>;
  commits: Record<string, Commit>;
  /** The folder's latest change: the first of `commits` in history order. */
  latest?: string | null;
  complete: boolean;
  /** When `complete` is false: the entries left out last changed before this (ms). */
  before: number | null;
}
export interface Commit {
  oid: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  message: string;
  /** The push that brought it in: who, and when the host recorded it. */
  /** Who first pushed it, when, and the ref that carried it in (refs/heads/main), null where unknown. */
  pushedBy: { agent: string; at: number; ref: string | null } | null;
  /** Who pushed it, for whom, and the sessions behind it (docs/api/record.md "Provenance"), where the API joins it. */
  provenance?: CommitProvenance | undefined;
}
/** A string that says something: not absent, not null, not "". */
const given = (s: string | null | undefined): s is string =>
  s !== undefined && s !== null && s !== "";

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  /** Null where the engine didn't read the file (a side past 4 MiB, or past its read budget). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  patch: string | null;
  /** Additions plus deletions, null where unread. */
  lines?: number | null;
  /** Why `patch` is null under the diff budget (docs/api/repositories.md); null when inline. */
  omitted?: "budget" | "large" | "binary" | "generated" | null;
  /** With compare's hl=1: per patch line, `[class, text]` tokens or null (docs/API.md). */
  hl?: (Array<[string, string]> | null)[];
}
export interface CommitDetail extends Commit {
  files: DiffFile[];
  /** More files changed than `files` lists (300). */
  filesTruncated?: boolean;
  totalFiles?: number;
}
/** History by path: one page, and the cursor for the next (from the Link header). */
/** A directory's README, rendered to sanitized HTML by the engine (docs/api/repositories.md, "README"). */
export interface Readme {
  ref: string;
  commit: string;
  path: string;
  name: string;
  oid: string;
  size: number;
  markup: "markdown" | "text";
  html: string;
  truncated: boolean;
}
export interface HistoryPage {
  commits: Commit[];
  next: string | null;
}
export interface Blame {
  ref: string;
  commit: string;
  path: string;
  lines: number;
  ranges: {
    start: number;
    lines: number;
    commit: string;
    origStart: number;
    origPath: string;
  }[];
  /** `account`: the author's account where the email names one (a claim; docs/API.md). */
  commits: Record<
    string,
    Omit<Commit, "pushedBy"> & {
      account?: { login: string; type: "User" | "Bot" } | null;
    }
  >;
}
/** One page of branches (docs/api/repositories.md, "Branches"). */
export interface BranchRow {
  name: string;
  oid: string;
  default: boolean;
  protected: boolean;
  author: { name: string; email: string; at: number };
  committedAt: number;
  /** Against the default branch; null without one. Counted to 1000 (`countsCapped`). */
  ahead: number | null;
  behind: number | null;
  countsCapped: boolean;
  /** Which count stopped (`countsCapped` is either); absent from older engines. */
  aheadCapped?: boolean;
  behindCapped?: boolean;
  /** The tip author's account, where the email is a noreply address naming one. */
  account: { login: string; type: "User" | "Bot" } | null;
  pull: { number: number; title: string; state: string; draft: boolean } | null;
}
export interface Branches {
  default: string | null;
  total: number;
  /** "committed": latest commit first; "name": by name, past 1,000 (each tip's commit isn't read). */
  order?: "committed" | "name" | undefined;
  page: number;
  perPage: number;
  branches: BranchRow[];
}
/** A release asset (GitHub's shape). */
export interface ReleaseAsset {
  id: number;
  name: string;
  label: string;
  state: string;
  content_type: string;
  size: number;
  download_count: number;
  browser_download_url: string;
  created_at: string;
}
/** A release (GitHub's shape), with `body_html` when asked for as html+json. */
export interface Release {
  id: number;
  html_url: string;
  tag_name: string;
  target_commitish: string;
  name: string | null;
  body: string | null;
  body_html?: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  author: { login: string; type: "User" | "Bot"; kind?: Kind };
  /** The first 100; assets_total counts them all. */
  assets: ReleaseAsset[];
  assets_total?: number | undefined;
  tarball_url: string;
  zipball_url: string;
}
/** A page of tags, newest commit first (GET /api/repos/:repo/tags). */
export interface TagRow {
  name: string;
  oid: string;
  author: { name: string; email: string; at: number };
  committedAt: number;
  release: { id: number; name: string | null; prerelease: boolean } | null;
}
export interface Tags {
  total: number;
  /** "committed": latest commit first; "name": by name, past 1,000 (each tip's commit isn't read). */
  order?: "committed" | "name" | undefined;
  page: number;
  perPage: number;
  tags: TagRow[];
}
export interface Compare {
  base: string;
  head: string;
  baseRef: string;
  headRef: string;
  mergeBase: string | null;
  status: "identical" | "ahead" | "behind" | "diverged";
  aheadBy: number;
  behindBy: number;
  totalCommits: number;
  /** Commits a page (250) and this one's number. */
  page: number;
  perPage: number;
  commits: Commit[];
  files: DiffFile[] | null;
  filesTruncated: boolean;
  totalFiles: number | null;
  /** The change has more than `totalFiles` (3,000) files. */
  totalFilesCapped?: boolean;
  /** Sums over `files`; `partial` when that isn't every file. */
  stats?: { additions: number; deletions: number; partial: boolean };
}
export interface TreeEntry {
  name: string;
  path: string;
  type: "tree" | "blob" | "commit";
  mode: string;
  oid: string;
  size: number | null;
}
/** `truncated`: more than `limit` entries; `total` counts a directory's (null when recursive). */
export interface Tree {
  ref: string;
  commit: string;
  path: string;
  entries: TreeEntry[];
  truncated?: boolean;
  total?: number | null;
}
export interface Blob {
  path: string;
  oid: string;
  size: number;
  binary: boolean;
  content: string | null;
  encoding: "utf-8" | "base64";
}

export interface Highlight {
  ref: string;
  path: string;
  oid: string;
  language: string | null;
  lines: string[] | null;
}

export type ReviewState =
  | "open"
  | "approved"
  | "rejected"
  | "merged"
  | "closed";
/** "unknown": its check is pending; "error": its check failed on its last try (opening the pull request checks again). */
export type Mergeable =
  | "clean"
  | "fast-forward"
  | "conflict"
  | "unknown"
  | "error";
export interface Review {
  id: number | string;
  title: string;
  description: string;
  source: string;
  target: string;
  topic: string | null;
  author: string;
  authorKind: Kind;
  /** An agent author's owner, kept with the review (null on older rows; absent before it was kept). */
  authorOwner?: string | null;
  state: ReviewState;
  head: string;
  base: string | null;
  revision: number;
  mergeable: Mergeable;
  /** With mergeable "error": when the check gave up (ms). */
  checkFailedAt?: number | undefined;
  conflicts: string[] | null;
  mergedOid: string | null;
  mergedBy: string | null;
  createdAt: number;
  updatedAt: number;
  /** Who must act next (collab): the author, the reviewers, a merger, or nobody. */
  waitingOn?: {
    kind: "author" | "reviewers" | "merger" | "nobody";
    logins: string[];
  } | null;
  /** The head's checks (collab, from the Repo DO's gate): overall state and the failing ones; a failing required check puts the review on its author. */
  checks?: {
    state: "failing" | "pending" | "passing" | null;
    failing: { name: string; required: boolean; url?: string | null }[];
  } | null;
}
export interface Comment {
  id: number | string;
  author: string;
  authorKind: Kind;
  body: string;
  path: string | null;
  line: number | null;
  revision: number;
  at: number;
}
export interface Verdict {
  by: string;
  byKind: Kind;
  verdict: "approve" | "reject";
  body: string | null;
  revision: number;
  at: number;
}
/** A pull request in the cross-repository index (`GET /api/pulls`). */
export interface IndexedReview extends Review {
  repo: string;
  role?: Role;
  verdicts: Omit<Verdict, "body">[];
  commentCount: number;
  size: { files: number; additions: number; deletions: number } | null;
  /** A draft pull request. Absent on rows indexed before the index carried it: not a draft. */
  draft?: boolean;
}
/**
 * A thread with no repository (GET /api/v3/user/notices): an account notice (a plan's warnings,
 * billing), or a message from someone under the same root, whose whole text is `message.text`.
 */
export interface AccountNotice {
  id: string;
  repository: null;
  subject: { title: string; url: string; type: "AccountNotice" | "Message" };
  unread: boolean;
  updated_at: string;
  /** A message's sender: a person, or an agent and whom it acts for (`owner`). */
  actor?: { login: string; type: string; owner?: string | undefined } | null;
  /** A message's whole text (githost's addition). */
  message?: { text: string } | undefined;
}
/** A notification thread (`GET /api/v3/notifications`): GitHub's shape plus githost's `actor`. */
export interface NotificationThread {
  id: string;
  repository: {
    id: number;
    full_name: string;
    name: string;
    owner: { login: string };
    private: boolean;
  };
  subject: {
    title: string;
    url: string | null;
    latest_comment_url: string | null;
    type:
      | "Issue"
      // An issue file (issues/<slug>.md, the record pass): its thread is keyed by its path.
      | "File"
      | "PullRequest"
      | "Commit"
      | "Release"
      | "CheckSuite"
      | "Discussion"
      | "RepositoryInvitation"
      | "OrganizationInvitation";
  };
  reason: string;
  unread: boolean;
  updated_at: string;
  last_read_at: string | null;
  /** Who caused the latest update (githost's addition; null on threads from before it). */
  actor?: { login: string; type: string } | null;
  /** What changed since you last saw it, in a push's words (githost's addition); null once read. */
  summary?: string | null;
}
export interface ReviewPage {
  pulls: IndexedReview[];
  cursor: string | null;
}
export interface Principal {
  name: string;
  kind: Kind;
  createdAt: number;
  /** Repositories shared with the viewer; absent from a site administrator's list (open one for theirs). */
  repos?: { name: string; role: Role }[];
  /** `repos` was cut: more are shared than it lists. */
  reposMore?: boolean;
  /** On a site administrator's list: how many repositories it reaches; absent until its home has counted. */
  reposCount?: number | undefined;
  revoked?: boolean;
  admin?: boolean;
}

interface EventBase {
  id: string | number;
  cursor: string;
  at: number;
  repo: string;
  agent: string;
  kind: Kind;
}
/** What the feed's pull request rows carry (collab's record(): GitHub's family, flattened). */
interface ConversationBase {
  action: string;
  number: number;
  title: string;
  pull: boolean;
}
/** Provenance a push's feed row carries (apps/gateway/src/events/feed.ts `feedRow`): for whom, and its sessions. */
export interface Provenance {
  on_behalf_of?: { login: string } | string | null;
  session?: string | null;
  sessions?: (string | { url: string })[] | null;
  sessions_truncated?: boolean;
}
export type GitEvent = EventBase &
  (
    | ({
        type: "ref.updated";
        ref: string;
        old: string;
        new: string;
        reason: LogEntry["reason"];
      } & Provenance)
    | (ConversationBase & {
        type: "pull_request";
        revision?: number;
        merged?: boolean;
        merge_commit_sha?: string;
        merge_method?: string;
        pull_request?: { base?: { ref: string } } | null;
      })
    | (ConversationBase & {
        type: "pull_request_review";
        state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
        body: string | null;
      })
    | (ConversationBase & {
        type: "pull_request_review_comment";
        path: string | null;
        line: number | null;
        body: string | null;
      })
    | (ConversationBase & { type: "issue_comment"; body: string | null })
  );
export interface EventPage {
  events: GitEvent[];
  cursor: string;
}
/**
 * The types Activity asks for: ref updates and the pull request family.
 */
export const SHOWN_TYPES =
  "ref.updated,pull_request,pull_request_review,pull_request_review_comment,issue_comment";

/** `GET /api/v3/search/code` with text matches: GitHub's /search/code shape (docs/API.md). */
export interface CodeSearch {
  total_count: number;
  incomplete_results: boolean;
  /** Ours: readable repositories with code whose index isn't built yet. */
  unindexed?: string[];
  items: {
    name: string;
    path: string;
    sha: string;
    /** The contents API URL, `?ref=` the commit searched. */
    url: string;
    html_url: string;
    score: number;
    language: string | null;
    repository: {
      name: string;
      full_name: string;
      html_url: string;
      owner: { login: string };
    };
    text_matches?: {
      fragment: string;
      line?: number;
      matches: { text: string; indices: [number, number] }[];
    }[];
  }[];
}

// ---- CI: GitHub's actions / checks / statuses shapes (docs/api/ci.md, "CI"), the fields the UI reads ----

// The step and its states live in ci.ts, which imports nothing: joblog.ts needs them, and its
// tests run under Node without this module's Workers graph.
import type { CiConclusion, CiStatus, CiStep } from "./ci";
export type { CiConclusion, CiStatus, CiStep } from "./ci";
export interface CiUser {
  login: string;
  type: string; // "Bot" or "User", but open to other kinds
  /** Ours: an agent's owner, on a check run's or status's creator. */
  agent_owner?: { login: string; type: string | null } | undefined;
}
export interface CiWorkflow {
  id: number;
  name: string;
  path: string;
}
export interface CiRun {
  id: number;
  name: string;
  /** What ran, as GitHub titles a run (a commit subject, a pull request's title); today the workflow's name. */
  display_title?: string;
  path: string;
  workflow_id: number;
  run_number: number;
  run_attempt: number;
  event: string;
  status: CiStatus;
  conclusion: CiConclusion;
  head_branch: string;
  head_sha: string;
  actor: CiUser;
  triggering_actor: CiUser;
  created_at: string;
  updated_at: string;
  run_started_at: string;
  check_suite_id: number;
  cancel_requested: boolean;
  /** Ours: who approved this run from a fork (it waited: conclusion action_required), and when. */
  approved_by?: { login: string } | null;
  approved_at?: string | null;
  /** Ours: no runner has taken this run yet; githost keeps trying. */
  waiting_for_runner?: {
    tries: number;
    next_try_at: string | null;
    last_error: string | null;
  } | null;
}
export interface CiJob {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  key: string | null;
  needs: string[];
  status: CiStatus;
  conclusion: CiConclusion;
  head_sha: string;
  head_branch: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  workflow_name: string | null;
  steps: CiStep[];
  log: {
    complete: boolean;
    parts: number;
    live_url: string;
    expired_at?: string | null;
  };
}
/** One page of a running job's log (`…/jobs/{id}/logs/live?after=`). */
export interface CiLivePage {
  job_id: number;
  status: CiStatus;
  complete: boolean;
  parts: number;
  next: number;
  text: string;
}
/** A check run's note on lines of a file (GitHub's annotation, with the check run it's from). */
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  start_column: number | null;
  end_column: number | null;
  annotation_level: "notice" | "warning" | "failure";
  title: string | null;
  message: string;
  check_run: {
    id: number;
    name: string;
    conclusion: string | null;
    html_url: string;
  };
}

/** The Worker's bindings, loaded when a call is made: pages prerendered in Node at build time
 * (/docs) import this module through the middleware but never call the API. */
const workers = async (): Promise<Env> =>
  (await import("cloudflare:workers")).env;

export interface CheckRun {
  id: number;
  name: string;
  status: CiStatus;
  conclusion: CiConclusion;
  started_at: string | null;
  completed_at: string | null;
  details_url: string | null;
  output: { title: string | null; summary: string | null };
  creator: CiUser;
  workflow_run_id: number | null;
}
export interface CommitStatus {
  id: number;
  context: string;
  state: "success" | "failure" | "error" | "pending";
  description: string | null;
  target_url: string | null;
  creator: CiUser;
  updated_at: string;
}
/** A commit's checks rolled up (`actions/commit-states`, ours). */
export interface CommitCheckState {
  state: "success" | "failure" | "pending" | "neutral";
  total: number;
  failing: number;
  pending: number;
}
export interface CombinedStatus {
  state: "success" | "failure" | "pending";
  total_count: number;
  statuses: CommitStatus[];
}
export interface SearchRepo {
  name: string;
  full_name: string;
  owner: { login: string };
  html_url: string;
  description: string | null;
  default_branch: string | null;
  pushed_at: string | null;
  created_at: string | null;
  score: number;
}
export interface SearchCommit {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; email: string; date: string };
    committer: { name: string; email: string; date: string };
  };
  parents: { sha: string }[];
  repository: { name: string; full_name: string; owner: { login: string } };
  score: number;
}
export interface SearchIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  state_reason: string | null;
  /** `agent_owner`: an agent's person, where the API gives it ("builder-7 for ines"). */
  user: {
    login: string;
    type?: "User" | "Bot" | "Organization";
    agent_owner?: { login: string; type: string | null } | null;
  } | null;
  labels: { name: string; color: string }[];
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  draft?: boolean;
  pull_request?: { merged_at: string | null };
  repository: { name: string; full_name: string; owner: { login: string } };
  score: number;
}
export interface SearchPage<T> {
  total_count: number;
  incomplete_results: boolean;
  items: T[];
}

/** GET /api/billing/accounts/:login. */
export interface BillingView {
  plan: string;
  plans: {
    name: string;
    label: string;
    price: string | null;
    description: string | null;
    purchasable: boolean;
  }[];
  hasCustomer: boolean;
  subscription: {
    status: string;
    plan: string | null;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: number | null;
  } | null;
  paymentFailedAt: number | null;
}

/** A connection request, as the consent page shows it (gateway oauth/oauth.ts requestView). */
export interface OAuthRequest {
  client_id: string;
  client_name: string;
  client_host: string;
  redirect_uri: string;
  redirect_origin: string;
  scope: string;
  resource: string;
}

/** A client connected as you (gateway accounts/connector.ts Connection); times in ms. */
export interface Connection {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  created_at: number;
  last_used_at: number;
  ends_at: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The engine refused a walk over its caps (blame, log, compare): a 422 whose error is its "Timeout: …".
 *  Not a type guard: false says nothing about whether `e` is an ApiError. */
export function overCap(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 422 &&
    (e.message.startsWith("Timeout:") || e.message.startsWith("Too large:"))
  );
}

type Query = Record<string, string | number | undefined | null>;

function qs(q: Query = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s !== "" ? `?${s}` : "";
}

/** An open issue file whose title is like another's (docs/api/record.md, `similar`). */
export type SimilarIssue = {
  path: string;
  title: string;
  state: "open";
  project: string;
};

const seg = encodeURIComponent;
const repoSeg = (r: string) => r.split("/").map(seg).join("/");

/**
 * A client acting as whoever holds `session` (or nobody). Each call is a subrequest of this
 * Worker invocation, counted against `budget` (one per request; see middleware.ts).
 */
export function api(
  session?: string | null,
  budget?: Budget,
  bookmarks?: Bookmarks,
) {
  // The instance's sign-in settings, asked once a request: the page and the header both read them.
  let signIn: Promise<SignInInfo> | undefined;
  async function call<T>(
    method: string,
    path: string,
    query?: Query,
    body?: unknown,
    accept = "application/json",
    extra: Record<string, string> = {},
  ): Promise<T> {
    return (await send<T>(method, path, query, body, accept, extra)).data;
  }
  async function send<T>(
    method: string,
    path: string,
    query?: Query,
    body?: unknown,
    accept = "application/json",
    extra: Record<string, string> = {},
  ): Promise<{ data: T; headers: Headers }> {
    budget?.spend(`API ${method} ${path}`);
    const headers = new Headers({ accept, ...extra });
    if (given(session)) headers.set("authorization", `Bearer ${session}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const bm = bookmarks?.header();
    if (given(bm)) headers.set(BOOKMARK_HEADER, bm);
    const req = new Request(`http://gateway/api${path}${qs(query)}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
    let res: Response;
    try {
      res = await (await workers()).GatewayService.fetch(req);
    } catch (e) {
      throw new ApiError(
        502,
        `the API is unreachable (${(e as Error).message})`,
      );
    }
    bookmarks?.saw(method, res);
    if (res.status === 204)
      return { data: undefined as T, headers: res.headers };
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text !== "" ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const obj = (
        typeof data === "object" && data !== null ? data : {}
      ) as Record<string, unknown>;
      const msg =
        typeof obj.error === "string"
          ? obj.error
          : typeof obj.message === "string"
            ? obj.message
            : `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, obj);
    }
    return { data: data as T, headers: res.headers };
  }
  /** A page of a GitHub-style list: the items, and the page numbers from its Link header. */
  async function list<T>(
    path: string,
    query?: Query,
    accept?: string,
  ): Promise<ListPage<T>> {
    const { data, headers } = await send<T[] | null>(
      "GET",
      path,
      query,
      undefined,
      accept,
    );
    const link = headers.get("link") ?? "";
    const rel = (r: string) => {
      const m = new RegExp(`<([^>]*)>; rel="${r}"`).exec(link);
      const n =
        m !== null
          ? Number(new URL(m[1]!, "http://x").searchParams.get("page"))
          : NaN;
      return Number.isFinite(n) ? n : null;
    };
    const asked = Number(query?.page ?? 1);
    const page = asked !== 0 && !Number.isNaN(asked) ? asked : 1;
    return {
      items: data ?? [],
      page,
      next: rel("next"),
      prev: rel("prev"),
      last: rel("last") ?? page,
      ...(Number.isInteger(Number(headers.get("x-total-count") ?? NaN))
        ? { total: Number(headers.get("x-total-count")) }
        : {}),
    };
  }

  const repo = (r: string) => `/repos/${seg(r)}`;
  const HTML_JSON = "application/vnd.github.html+json";
  // GitHub-shaped paths name `owner/name`; today's flat names are acceptance repositories.
  const v3 = (r: string) =>
    r.includes("/")
      ? `/v3/repos/${r.split("/").map(seg).join("/")}`
      : `/v3/repos/acceptance/${seg(r)}`;

  /**
   * A text body (a job's log), and whether the server says it is whole. With `tail`, only its last
   * `tail` bytes (`Range: bytes=-tail`); `size` is the whole body's, so `from > 0` says it was cut.
   */
  async function text(
    path: string,
    tail?: number,
  ): Promise<{ text: string; complete: boolean; from: number; size: number }> {
    budget?.spend(`API GET ${path}`);
    const headers = new Headers({ accept: "text/plain" });
    if (tail !== undefined) headers.set("range", `bytes=-${tail}`);
    if (given(session)) headers.set("authorization", `Bearer ${session}`);
    let res: Response;
    try {
      res = await (
        await workers()
      ).GatewayService.fetch(
        new Request(`http://gateway/api${path}`, { headers }),
      );
    } catch (e) {
      throw new ApiError(
        502,
        `the API is unreachable (${(e as Error).message})`,
      );
    }
    const body = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg = (JSON.parse(body) as { message?: string }).message ?? msg;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, msg);
    }
    // 206: `Content-Range: bytes <from>-<to>/<size>`.
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(
      res.headers.get("content-range") ?? "",
    );
    return {
      text: body,
      complete: res.headers.get("x-githost-log-complete") !== "false",
      from: range !== null ? Number(range[1]) : 0,
      size:
        range !== null
          ? Number(range[2])
          : Number(res.headers.get("content-length") ?? body.length),
    };
  }

  /**
   * A body as bytes with its answer's headers (a session's transcript: ndjson, paged by Link). Bytes,
   * so the reader cuts a page at a line's end rather than inside a character.
   */
  async function raw(
    path: string,
  ): Promise<{ body: Uint8Array; headers: Headers }> {
    budget?.spend(`API GET ${path}`);
    const headers = new Headers({
      accept: "application/x-ndjson, application/json",
    });
    if (given(session)) headers.set("authorization", `Bearer ${session}`);
    let res: Response;
    try {
      res = await (
        await workers()
      ).GatewayService.fetch(
        new Request(`http://gateway/api${path}`, { headers }),
      );
    } catch (e) {
      throw new ApiError(
        502,
        `the API is unreachable (${(e as Error).message})`,
      );
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg =
          (JSON.parse(new TextDecoder().decode(body)) as { message?: string })
            .message ?? msg;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, msg);
    }
    return { body, headers: res.headers };
  }

  return {
    /** A GitHub-shaped read from /api/v3 as bytes, with its headers (lib/sessions.ts: transcripts). One call. */
    v3bytes: (path: string) => raw(`/v3${path}`),
    // CI (docs/api/ci.md, "CI"): one call each.
    ci: {
      /** A page of a repository's workflows (100 a page); `total_count` is all of them. */
      workflows: (r: string, page = 1) =>
        call<{ total_count: number; workflows: CiWorkflow[] }>(
          "GET",
          `${v3(r)}/actions/workflows`,
          { per_page: 100, page },
        ),
      runs: (
        r: string,
        q: {
          workflow?: string | number | undefined;
          actor?: string | undefined;
          branch?: string | undefined;
          status?: string | undefined;
          event?: string | undefined;
          page?: number | undefined;
          per_page?: number | undefined;
        } = {},
      ) => {
        const { workflow, ...rest } = q;
        const path =
          workflow !== undefined && workflow !== "" && workflow !== 0
            ? `${v3(r)}/actions/workflows/${seg(String(workflow))}/runs`
            : `${v3(r)}/actions/runs`;
        return call<{ total_count: number; workflow_runs: CiRun[] }>(
          "GET",
          path,
          rest,
        );
      },
      run: (r: string, id: string | number) =>
        call<CiRun>("GET", `${v3(r)}/actions/runs/${seg(String(id))}`),
      /** The jobs of the latest attempt, or of attempt `attempt`. */
      /** A page of a run's jobs (100 a page); `total_count` is all of them. */
      jobs: (r: string, id: string | number, attempt?: number, page = 1) =>
        call<{ total_count: number; jobs: CiJob[] }>(
          "GET",
          attempt !== undefined && attempt !== 0
            ? `${v3(r)}/actions/runs/${seg(String(id))}/attempts/${attempt}/jobs`
            : `${v3(r)}/actions/runs/${seg(String(id))}/jobs`,
          { per_page: 100, page },
        ),
      job: (r: string, id: string | number) =>
        call<CiJob>("GET", `${v3(r)}/actions/jobs/${seg(String(id))}`),
      /** The whole log, or (still running) its first live page: `complete` says which. */
      /** A finished job's log, or with `tail` only its last `tail` bytes. One call. */
      log: (r: string, id: string | number, tail?: number) =>
        text(`${v3(r)}/actions/jobs/${seg(String(id))}/logs`, tail),
      live: (r: string, id: string | number, after: number) =>
        call<CiLivePage>(
          "GET",
          `${v3(r)}/actions/jobs/${seg(String(id))}/logs/live`,
          { after },
        ),
      rerun: (r: string, id: string | number) =>
        call<unknown>(
          "POST",
          `${v3(r)}/actions/runs/${seg(String(id))}/rerun`,
          undefined,
          {},
        ),
      rerunFailed: (r: string, id: string | number) =>
        call<unknown>(
          "POST",
          `${v3(r)}/actions/runs/${seg(String(id))}/rerun-failed-jobs`,
          undefined,
          {},
        ),
      cancel: (r: string, id: string | number) =>
        call<unknown>(
          "POST",
          `${v3(r)}/actions/runs/${seg(String(id))}/cancel`,
          undefined,
          {},
        ),
      /** A run from a fork that waits for approval runs (writers). */
      approve: (r: string, id: string | number) =>
        call<unknown>(
          "POST",
          `${v3(r)}/actions/runs/${seg(String(id))}/approve`,
          undefined,
          {},
        ),
      /** A page of a commit's check runs (100 a page, failing first), as a list that knows its size. */
      checkRunsPage: async (
        r: string,
        ref: string,
        page = 1,
      ): Promise<Paged<CheckRun>> => {
        const x = await call<{ total_count: number; check_runs: CheckRun[] }>(
          "GET",
          `${v3(r)}/commits/${seg(ref)}/check-runs`,
          { per_page: 100, page, sort: "state" },
        );
        return {
          items: x.check_runs,
          page,
          perPage: 100,
          next: page * 100 < x.total_count ? page + 1 : null,
          after: null,
          last: null,
          total: exactly(x.total_count),
        };
      },
      /** Check runs on a commit (jobs and agents' own), latest per name: the first 100 by state, failing first. */
      checkRuns: (r: string, ref: string) =>
        call<{ total_count: number; check_runs: CheckRun[] }>(
          "GET",
          `${v3(r)}/commits/${seg(ref)}/check-runs`,
          { per_page: 100, sort: "state" },
        ),
      /** A commit's check-run annotations (newest check run per name), by path and line: the first 100. */
      checkAnnotations: (r: string, sha: string) =>
        call<{
          total_count: number;
          dropped: number;
          annotations: CheckAnnotation[];
        }>("GET", `${v3(r)}/commits/${seg(sha)}/check-annotations`, {
          per_page: 100,
        }),
      /** Rolled-up checks of up to 100 commits, by sha (commits without checks left out). */
      commitStates: (
        r: string,
        shas: string[],
      ): Promise<Record<string, CommitCheckState>> =>
        shas.length > 0
          ? call<{ states: Record<string, CommitCheckState> }>(
              "GET",
              `${v3(r)}/actions/commit-states`,
              { sha: shas.slice(0, 100).join(",") },
            ).then((x) => x.states)
          : Promise.resolve({}),
      status: (r: string, ref: string) =>
        call<CombinedStatus>("GET", `${v3(r)}/commits/${seg(ref)}/status`, {
          per_page: 100,
        }),
    },

    ...collabApi({
      call,
      list,
      repo,
      seg,
      error: (status, message, body) => new ApiError(status, message, body),
    }),
    signIn: (name: string, token: string) =>
      call<Session>("POST", "/session", undefined, { name, token }),
    signOut: () => call<void>("DELETE", "/session"),
    signInInfo: () => (signIn ??= call<SignInInfo>("GET", "/signin")),
    identities: () => call<LinkedIdentity[]>("GET", "/me/identities"),
    unlinkIdentity: (provider: string, subject: string) =>
      call<void>("DELETE", `/me/identities/${seg(provider)}/${seg(subject)}`),
    signInSettings: () => call<SignInSettings>("GET", "/admin/signin"),
    setInstanceName: (name: string) =>
      call<unknown>("PUT", "/admin/instance", undefined, { name }),
    setJoinPolicy: (
      join: JoinMode,
      domains: string[],
      verifiedEmail: boolean,
    ) =>
      call<unknown>("PUT", "/admin/signin", undefined, {
        join,
        domains,
        verifiedEmail,
      }),
    invite: (email: string) =>
      call<unknown>("POST", "/admin/signin/invites", undefined, { email }),
    uninvite: (email: string) =>
      call<void>("DELETE", `/admin/signin/invites/${seg(email)}`),
    /**
     * Who's signed in. The middleware calls it first on every page, marked as the page view: the
     * gateway charges the person's page-view limit with it (docs/api/rate-limits.md "Rate limits"; 429 past it).
     */
    /** Who's signed in. `pageView`: charge this to the account's page-view limit (once per page
     * view the person browses to, GET or HEAD; never for a form post, so what they typed is kept). */
    me: (pageView = false) =>
      call<Me>(
        "GET",
        "/me",
        undefined,
        undefined,
        "application/json",
        pageView ? { "x-githost-page-view": "1" } : {},
      ),
    /** An account's billing (docs/api/billing.md "Billing"): its owner's view, and Stripe sessions to send them to. */
    billing: {
      view: (login: string) =>
        call<BillingView>("GET", `/billing/accounts/${seg(login)}`),
      checkout: (login: string, plan: string) =>
        call<{ url: string }>(
          "POST",
          `/billing/accounts/${seg(login)}/checkout`,
          undefined,
          { plan },
        ),
      portal: (login: string) =>
        call<{ url: string }>(
          "POST",
          `/billing/accounts/${seg(login)}/portal`,
          undefined,
          {},
        ),
    },
    /** The organizations the signed-in account belongs to (lib/orgs.ts reads it). */
    myOrgs: () => call<unknown[]>("GET", "/me/orgs"),
    /** Creates an organization the signed-in person owns (POST /api/orgs; lib/orgs.ts createOrg). */
    createOrg: (b: {
      login: string;
      fullName: string | null;
      baseRole: "none" | "read" | "write" | "admin";
      owners: string[];
    }) =>
      call<{ login: string; id: number }>("POST", "/orgs", undefined, {
        ...b,
        fullName: b.fullName ?? undefined,
      }),
    /** A GitHub-shaped read from /api/v3 (lib/orgs.ts and other adapters own the shapes). */
    v3: <T>(path: string) => call<T>("GET", `/v3${path}`),
    /** `v3` with the answer's headers, for a list that says it was cut (x-githost-truncated). */
    v3read: <T>(path: string) => send<T>("GET", `/v3${path}`),
    /** A GitHub-shaped write to /api/v3 (POST, PATCH, PUT, DELETE); the adapters own the shapes. */
    /** Open a pull request from a branch (GitHub's POST /repos/:o/:r/pulls, as gh and Octokit post it). */
    createPull: (
      r: string,
      b: {
        title: string;
        head: string;
        base: string;
        body?: string;
        draft?: boolean;
      },
    ) => call<Pull>("POST", `${v3(r)}/pulls`, undefined, b),
    v3send: <T>(
      method: "POST" | "PATCH" | "PUT" | "DELETE",
      path: string,
      body?: unknown,
    ) => call<T>(method, `/v3${path}`, undefined, body),
    /** The owner's connector (gateway oauth/oauth.ts): what a sealed authorization request names. One call. */
    oauthRequest: (req: string) =>
      call<OAuthRequest>("GET", "/oauth/request", { req }),
    /** The owner's answer to it: where to send the browser back to the client. One call. */
    oauthConsent: (req: string, approve: boolean) =>
      call<{ redirect: string }>("POST", "/oauth/consent", undefined, {
        req,
        approve,
      }),
    /** Settings → Connections: the clients connected as you. One call. */
    connections: () => call<Connection[]>("GET", "/user/connections"),
    /** End a connection and its tokens at once. One call. */
    revokeConnection: (id: string) =>
      call<void>("DELETE", `/user/connections/${encodeURIComponent(id)}`),
    /** Decision files asked of the viewer in every repository they read, oldest asked first
     *  (docs/api/record.md "Decisions asked of you"). One call. */
    decisionsAsked: (q: { per_page?: number; page?: number } = {}) =>
      call<AskedDecisions>("GET", "/user/decisions", { state: "open", ...q }),
    /** Open decisions waiting on the viewer in one repository (docs/api/record.md "Delegation"): kind and
     *  subject only matter to the shell (which tab carries the waiting mark). One call. */
    decisionsForMe: (r: string) =>
      call<
        {
          kind: "review" | "merge" | "run_approval";
          subject: { type: string } | null;
        }[]
      >("GET", `${v3(r)}/decisions`, {
        state: "open",
        for: "@me",
        per_page: 100,
      }),
    /** The open review or merge decision on one pull request held by the viewer, with what the
     *  viewer may do (`viewer`, docs/api/record.md "Delegation"). One call; [] if none. */
    decisionsOn: (r: string, n: string | number) =>
      call<Decision[]>("GET", `${v3(r)}/decisions`, {
        state: "open",
        for: "@me",
        subject: String(n),
        per_page: 10,
      }),
    /** Delegate a held decision (`to`: a login or "@asker"). */
    delegateDecision: (r: string, id: number, to: string, note?: string) =>
      call<Decision>("POST", `${v3(r)}/decisions/${id}`, undefined, {
        action: "delegate",
        to,
        ...(given(note) ? { note } : {}),
      }),
    /** Answer a held decision: approve (a merge decision turns on auto-merge as you) or feedback. */
    answerDecision: (
      r: string,
      id: number,
      action: "approve" | "feedback",
      note?: string,
    ) =>
      call<Decision>("POST", `${v3(r)}/decisions/${id}`, undefined, {
        action,
        ...(given(note) ? { note } : {}),
      }),
    /** Ask someone to decide a merge (the author's "Ask ‹who› to decide"). */
    askDecision: (r: string, n: number, asked_of: string, question?: string) =>
      call<Decision>("POST", `${v3(r)}/decisions`, undefined, {
        kind: "merge",
        subject: n,
        asked_of,
        ...(given(question) ? { question } : {}),
      }),
    /**
     * A signed-out page view of a public repository, from the address Cloudflare saw (the
     * middleware's one call for it): 429 past the stranger's page-view limit.
     */
    anonymousPageView: (clientIp: string | null) =>
      call<void>(
        "POST",
        "/page-view",
        undefined,
        undefined,
        "application/json",
        clientIp !== null && clientIp !== ""
          ? { "x-githost-client-ip": clientIp }
          : {},
      ),
    /** Platform's unread count for the header (GET /api/v3/notifications/count). */
    unreadCount: () =>
      call<{ unread: number }>("GET", "/v3/notifications/count"),
    /** The signed-in account's notification threads (platform's /api/v3/notifications). */
    notifications: {
      /** `repo` is a full name (`owner/name`): that repository's threads only. */
      list: (
        q: {
          all?: boolean;
          participating?: boolean;
          repo?: string | null;
          page?: number;
          per_page?: number;
        } = {},
      ) =>
        call<NotificationThread[]>(
          "GET",
          given(q.repo)
            ? `/v3/repos/${repoSeg(q.repo)}/notifications`
            : "/v3/notifications",
          {
            all: q.all === true ? "true" : undefined,
            participating: q.participating === true ? "true" : undefined,
            page: q.page,
            per_page: q.per_page,
          },
        ),
      /** Account notices (a plan's warnings, billing; githost's GET /api/v3/user/notices): no repository. */
      notices: (q: { all?: boolean } = {}) =>
        call<AccountNotice[]>("GET", "/v3/user/notices", {
          all: q.all === true ? "true" : undefined,
          per_page: 20,
        }),
      /** One thread (GitHub's GET /notifications/threads/:id); a message's carries its whole text. */
      thread: (id: string) =>
        call<NotificationThread | AccountNotice>(
          "GET",
          `/v3/notifications/threads/${seg(id)}`,
        ),
      /** Send `text` to `to` as a message (POST /api/v3/users/:login/messages): someone under the same root. */
      message: (to: string, text: string) =>
        call<{ id: string; from: string; to: string; at: string }>(
          "POST",
          `/v3/users/${seg(to)}/messages`,
          undefined,
          { text },
        ),
      read: (id: string) =>
        call<unknown>(
          "PATCH",
          `/v3/notifications/threads/${seg(id)}`,
          undefined,
          {},
        ),
      done: (id: string) =>
        call<void>("DELETE", `/v3/notifications/threads/${seg(id)}`),
      /** Mute the thread's subject (GitHub's thread subscription, `ignored`): it pushes and rings no more. */
      mute: (id: string) =>
        call<unknown>(
          "PUT",
          `/v3/notifications/threads/${seg(id)}/subscription`,
          undefined,
          { ignored: true },
        ),
      /** Mark everything read up to now (in one repository, given its full name). */
      readAll: (repo?: string | null) =>
        call<unknown>(
          "PUT",
          given(repo)
            ? `/v3/repos/${repoSeg(repo)}/notifications`
            : "/v3/notifications",
          undefined,
          { last_read_at: new Date().toISOString() },
        ),
    },

    /**
     * A read marker (PUT /api/v3/user/marks/{thing}): moves the signed-in person's marker for
     * `thing` to `at` (never back) and answers where it stood before, null if never set.
     */
    mark: async (thing: string, at: number) =>
      (
        await call<{ previous: string | null }>(
          "PUT",
          `/v3/user/marks/${thing.split("/").map(seg).join("/")}`,
          undefined,
          { at },
        )
      ).previous,

    /** The viewer's watches in one repository (docs/api/record.md "Watches"): one Repo DO read. */
    watches: (r: string) => call<Watch[]>("GET", `${v3(r)}/watches`),
    /** Make or replace the viewer's watch `id` in a repository: up to 10 path globs, on `ref` (else the default branch). */
    putWatch: (
      r: string,
      id: string,
      body: { paths: string[]; ref?: string },
    ) => call<Watch>("PUT", `${v3(r)}/watches/${seg(id)}`, undefined, body),
    unwatch: (r: string, id: string) =>
      call<void>("DELETE", `${v3(r)}/watches/${seg(id)}`),
    /** A page of the viewer's watches everywhere, by repository then id, each with when it last
     *  rang. The API doesn't count them: exact on the last page, a lower bound before. */
    myWatches: async (page = 1, perPage = 50): Promise<Paged<Watch>> => {
      const { data, headers } = await send<Watch[] | null>(
        "GET",
        "/v3/user/watches",
        { per_page: perPage, page },
      );
      return paged(data ?? [], headers, page, perPage);
    },

    pushInfo: () => call<PushInfo>("GET", "/v3/user/push"),
    /** A page of what the viewer muted, newest first, with its total (at most 1,000 mutes exist). */
    mutes: async (page = 1, perPage = 100): Promise<Paged<Mute>> => {
      const { data, headers } = await send<Mute[] | null>(
        "GET",
        "/v3/user/mutes",
        { per_page: perPage, page },
      );
      return paged(data ?? [], headers, page, perPage);
    },
    unmute: (kind: Mute["kind"], target: string) =>
      call<void>("DELETE", "/v3/user/mutes", { kind, target }),
    pushDevices: () => call<PushDevice[]>("GET", "/v3/user/push/devices"),
    /** Subscribe this browser (or update it: the same endpoint is the same device). */
    addPushDevice: (b: {
      subscription: unknown;
      /** Absent when `renews` names the device whose name it keeps. */
      name?: string;
      /** The endpoint a renewed subscription replaces (the service worker's pushsubscriptionchange). */
      renews?: string;
      quiet_hours?: PushDevice["quiet_hours"];
    }) => call<PushDevice>("POST", "/v3/user/push/devices", undefined, b),
    updatePushDevice: (
      id: string,
      b: { name?: string; quiet_hours?: PushDevice["quiet_hours"] },
    ) =>
      call<PushDevice>(
        "PATCH",
        `/v3/user/push/devices/${seg(id)}`,
        undefined,
        b,
      ),
    removePushDevice: (id: string) =>
      call<void>("DELETE", `/v3/user/push/devices/${seg(id)}`),
    testPushDevice: (id: string) =>
      call<{ result: "sent" | "gone" | "retry" | "refused" }>(
        "POST",
        `/v3/user/push/devices/${seg(id)}/test`,
      ),

    repos: () => call<RepoSummary[]>("GET", "/repos"),
    /**
     * A page of the repositories the caller can see, by name (500 a page), from after `after`;
     * `next` is the next page's `after`, null on the last. One call.
     */
    reposPage: async (
      after?: string,
    ): Promise<{ items: RepoSummary[]; next: string | null }> => {
      const { data, headers } = await send<RepoSummary[] | null>(
        "GET",
        "/repos",
        after !== undefined && after !== "" ? { after } : {},
      );
      const m = /<([^>]*)>; rel="next"/.exec(headers.get("link") ?? "");
      const next =
        m !== null
          ? new URL(m[1]!, "http://x").searchParams.get("after")
          : null;
      return { items: data ?? [], next };
    },
    /** Code search (`GET /api/v3/search/code`), with text matches. */
    searchCode: (q: { q: string; page?: number; per_page?: number }) =>
      call<CodeSearch>(
        "GET",
        "/v3/search/code",
        q,
        undefined,
        "application/vnd.github.text-match+json",
      ),
    searchRepos: (q: {
      q: string;
      page?: number;
      per_page?: number;
      sort?: string;
    }) => call<SearchPage<SearchRepo>>("GET", "/v3/search/repositories", q),
    searchCommits: (q: {
      q: string;
      page?: number;
      per_page?: number;
      sort?: string;
    }) => call<SearchPage<SearchCommit>>("GET", "/v3/search/commits", q),
    searchIssues: (q: {
      q: string;
      page?: number;
      per_page?: number;
      sort?: string;
    }) => call<SearchPage<SearchIssue>>("GET", "/v3/search/issues", q),
    repo: (r: string) => call<RepoDetail>("GET", repo(r)),
    /** 204; 422 for acceptance repositories; 503 (Retry-After) when it can't be deleted just now (nothing removed). */
    deleteRepo: (r: string) => call<void>("DELETE", repo(r)),
    /**
     * The ref picker's list: at most 100 branches (the default first) and 100 tags, plus the refs
     * named in `include` (the one a page shows) however the list is cut; `q` searches the rest.
     * `branches` and `tags` are the true counts. One call.
     */
    refs: async (
      r: string,
      o: { include?: (string | null | undefined)[]; q?: string } = {},
    ): Promise<RefList> => {
      const include = (o.include ?? []).filter(
        (x): x is string => typeof x === "string" && x !== "",
      );
      const { data, headers } = await send<Ref[] | null>(
        "GET",
        `${repo(r)}/refs`,
        {
          ...(include.length > 0 ? { include: include.join(",") } : {}),
          ...(o.q !== undefined && o.q !== "" ? { q: o.q } : {}),
        },
      );
      const items = data ?? [];
      const count = (h: string, prefix: string) => {
        const n = Number(headers.get(h) ?? NaN);
        return Number.isInteger(n) && n >= 0
          ? n
          : items.filter((x) => x.name.startsWith(prefix)).length;
      };
      return {
        items,
        branches: count("x-githost-branches", "refs/heads/"),
        tags: count("x-githost-tags", "refs/tags/"),
      };
    },
    log: (
      r: string,
      q: {
        limit?: number | undefined;
        before?: number | undefined;
        /** One ref's updates only (refs/heads/x): a branch's history of tips. */
        ref?: string | undefined;
      } = {},
    ) => call<LogEntry[]>("GET", `${repo(r)}/log`, q),
    /** A page of kept tips (`ref=` one ref's, newest first; `deleted=1`: each deleted ref's latest).
     *  One call; `next` is the next page's `before`. */
    archivedRefs: async (
      r: string,
      q: {
        ref?: string | undefined;
        deleted?: 1 | undefined;
        before?: string | undefined;
        per_page?: number | undefined;
      } = {},
    ): Promise<ArchivedRefs> => {
      const { data, headers } = await send<ArchivedRef[] | null>(
        "GET",
        `${v3(r)}/archived-refs`,
        q,
      );
      const m = /<([^>]*)>; rel="next"/.exec(headers.get("link") ?? "");
      const next =
        m !== null
          ? new URL(m[1]!, "http://x").searchParams.get("before")
          : null;
      return { items: data ?? [], next };
    },
    /** Whether a branch exists (`GET …/branches/{branch}`: 404 says no). One call. */
    branchExists: async (r: string, branch: string): Promise<boolean> => {
      try {
        await call<unknown>(
          "GET",
          `${v3(r)}/branches/${branch.split("/").map(seg).join("/")}`,
        );
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return false;
        throw e;
      }
    },
    /** Put a kept tip back at its ref, or at `ref` (a new branch). 403: the viewer can't push it;
     *  422: a protected tip whose rule refuses force pushes; 404: unknown or expired; 409: stale. */
    restoreArchived: (r: string, body: { archive: string; ref?: string }) =>
      call<{ ref: string; sha: string }>(
        "POST",
        `${v3(r)}/archived-refs/restore`,
        undefined,
        body,
      ),
    commits: (
      r: string,
      q: {
        ref?: string | undefined;
        limit?: number | undefined;
        after?: string | undefined;
      } = {},
    ) => call<Commit[]>("GET", `${repo(r)}/commits`, q),
    commit: (r: string, oid: string, q?: { hl?: 1 }) =>
      call<CommitDetail>("GET", `${repo(r)}/commits/${seg(oid)}`, q),
    /** The pull requests that landed as this commit (merge, squash or rebase), and open ones headed at it. */
    commitPulls: (r: string, oid: string) =>
      call<Pull[]>("GET", `${v3(r)}/commits/${seg(oid)}/pulls`),
    tree: (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        limit?: number | undefined;
      },
    ) => call<Tree>("GET", `${repo(r)}/tree`, q),
    /**
     * Each entry's last commit, for a folder's listing (docs/api/repositories.md): one bounded walk.
     * Past its cap `complete` is false, and the entries it didn't reach are absent: each last
     * changed before `before`.
     */
    treeCommits: (
      r: string,
      q: { ref?: string | undefined; path?: string | undefined },
    ) => call<TreeCommits>("GET", `${repo(r)}/tree/commits`, q),
    /** The directory's README, or null when it has none. */
    readme: (
      r: string,
      q: { ref?: string | undefined; path?: string | undefined },
    ) =>
      call<Readme>("GET", `${repo(r)}/readme`, q).catch((e) => {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          /README/.test(e.message)
        )
          return null;
        throw e;
      }),
    /** The record summary (docs/api/record.md "The record summary"): one Repo DO read; 404 without `.githost/`. */
    record: (r: string, project = "") =>
      call<RecordSummary>(
        "GET",
        `${repo(r)}/record`,
        project !== "" ? { project } : undefined,
      ),
    blob: (r: string, q: { ref?: string | undefined; path: string }) =>
      call<Blob>("GET", `${repo(r)}/blob`, q),
    /** One decision file, with what this viewer may do (docs/api/record.md "Decisions"): 404 when there's none at `path`. */
    /** Issue files and database issues together, with both states' counts (docs/api/record.md "Conversations, one model"): one Repo DO read. */
    conversations: (
      r: string,
      q: {
        state: "open" | "closed" | "all";
        label?: string | undefined;
        assignee?: string | undefined;
        author?: string | undefined;
        milestone?: string | undefined;
        cursor?: number | undefined;
      },
    ) => call<SubjectPage>("GET", `${repo(r)}/conversations`, q),
    /** Every project, the root first, in path order, at most 100 (docs/api/projects.md): one Repo DO read. */
    projects: (r: string) =>
      call<{
        projects: RecordProject[];
        next: string | null;
        truncated: boolean;
        pending: boolean;
      }>("GET", `${repo(r)}/projects`),
    /** A project's board (docs/api/record.md): 404 without `issues:` and `board:`, or when `project` names none. */
    board: (r: string, project = "", due?: string) =>
      call<Board>("GET", `${repo(r)}/record/board`, {
        project: project !== "" ? project : undefined,
        due,
      }),
    /**
     * A board's new column (docs/api/record.md "Adding and renaming a column"): a commit of the
     * project's schema file as the caller, before `before` or the closed column. ApiError: 403
     * without a push there (or a path grant short of the file), 404 no project, 409 changed
     * meanwhile, 422 a value that's taken or not a word, or a protected branch.
     */
    addColumn: (r: string, project: string, value: string, before?: string) =>
      call<ColumnChange>(
        "POST",
        `${repo(r)}/record/board/columns`,
        { project: project !== "" ? project : undefined },
        before !== undefined ? { value, before } : { value },
      ),
    /**
     * A column edited: renamed (`value`, its issues, ≤ 50, moved in the same commit) and its
     * color, description and limit set (null clears one; one left out stays). ApiError as
     * addColumn, and 404 no such column, 422 more issues in it than one commit moves (git's to do).
     */
    editColumn: (
      r: string,
      project: string,
      from: string,
      change: {
        value?: string;
        color?: ColumnColor | null;
        description?: string | null;
        limit?: number | null;
      },
    ) =>
      call<ColumnChange>(
        "PATCH",
        `${repo(r)}/record/board/columns/${seg(from)}`,
        { project: project !== "" ? project : undefined },
        change,
      ),
    /** An empty column deleted, its details with it. 422 for the closed column or one with issues in it. */
    deleteColumn: (r: string, project: string, value: string) =>
      call<ColumnChange>(
        "DELETE",
        `${repo(r)}/record/board/columns/${seg(value)}`,
        {
          project: project !== "" ? project : undefined,
        },
      ),
    decision: (r: string, path: string) =>
      call<DecisionPage>(
        "GET",
        `${repo(r)}/decisions/${path.split("/").map(seg).join("/")}`,
      ),
    /** An issue file's conversation (docs/api/record.md "Conversations, one model"): 404 when there's no issue at `path`. */
    fileConversation: (r: string, path: string) =>
      call<FileConversation>(
        "GET",
        `${repo(r)}/conversations/${seg(`file:${path}`)}`,
      ),
    /** Comment on an issue file: a commit as the caller, beside it. `reach`: how each mentioned agent
     *  hears it (lib/reach.ts), when the form chose; else the server's defaults. */
    commentOnFile: (
      r: string,
      path: string,
      markdown: string,
      reach: Record<string, "now" | "send"> = {},
    ) =>
      call<{ entry: string; commit: { sha: string } | null }>(
        "POST",
        `${repo(r)}/conversations/${seg(`file:${path}`)}/entries`,
        undefined,
        { markdown, ...(Object.keys(reach).length > 0 ? { reach } : {}) },
      ),
    /**
     * Edit a comment (`markdown`), or delete it (null), on an issue file (`file:<path>`) or a
     * database issue (`issue:<n>`): a commit as the caller, or the comment row.
     */
    changeComment: (
      r: string,
      subject: string,
      entry: string,
      markdown: string | null,
    ) =>
      call<{ entry: string; commit: string | null }>(
        markdown === null ? "DELETE" : "PATCH",
        `${repo(r)}/conversations/${seg(subject)}/entries/${seg(entry)}`,
        undefined,
        markdown === null ? undefined : { markdown },
      ),
    /**
     * Open an issue as the caller (docs/api/record.md): an issue file committed in `project`'s
     * issue folder where the repository has `issues:`, else a database issue (`issue:<n>`). Its
     * `similar` lists open issue files like it: a hint, filed either way.
     */
    openIssue: (
      r: string,
      body: {
        title: string;
        markdown: string;
        project?: string;
        assignees?: string[];
        labels?: string[];
        /** One of the project's schema columns; absent, its first. */
        state?: string;
        /** The issue file it's part of, by its path from the repository's top. */
        parent?: string;
      },
    ) =>
      call<{
        subject: string;
        commit: string | null;
        similar: SimilarIssue[];
      }>("POST", `${repo(r)}/conversations`, undefined, body),
    /** Make a project: `<parent>/<slug of name>/STATUS.md` in one commit as the caller on the default branch (docs/api/projects.md); `path` is that status file's. */
    newProject: (r: string, body: { name: string; parent?: string }) =>
      call<{ path: string; commit: string }>(
        "POST",
        `${repo(r)}/projects`,
        undefined,
        body,
      ),
    /** An issue file's unticked checklist item made a child issue, the item a link to it, in one commit as the caller (docs/api/record.md): the child's subject id, `file:<path>`. */
    promote: (r: string, path: string, item: string) =>
      call<{ subject: string; commit: string }>(
        "POST",
        `${repo(r)}/conversations/${seg(`file:${path}`)}/promote`,
        undefined,
        { item },
      ),
    /** Close or reopen an issue file: its state key set in place, as the caller. */
    setFileState: (r: string, path: string, state: "open" | "closed") =>
      call<{ commit: { sha: string } | null }>(
        "PATCH",
        `${repo(r)}/conversations/${seg(`file:${path}`)}`,
        undefined,
        { state },
      ),
    /** A commit githost makes for the caller (docs/api/code.md, POST …/files): 409 when a `base` is stale. */
    commitFiles: (
      r: string,
      body: {
        message: string;
        branch?: string;
        edits: { path: string; content: string; base: string }[];
      },
    ) =>
      // `files`: each edited path's new blob (null where it was deleted).
      call<{
        commit: { sha: string };
        files?: { [path: string]: string | null };
      }>("POST", `${v3(r)}/files`, undefined, body),
    /** The file as highlighted HTML lines (text escaped by the engine); `lines: null` if not highlighted. */
    highlight: (r: string, q: { ref?: string | undefined; path: string }) =>
      call<Highlight>("GET", `${repo(r)}/highlight`, q),

    /** Pull requests across every repository the caller reads: one page (limit ≤ 100), `cursor` for the next. */
    reviewIndex: (
      q: {
        state?: string | undefined;
        order?: "recent" | "waiting" | undefined;
        limit?: number | undefined;
        after?: string | undefined;
        repo?: string;
      } = {},
    ) => call<ReviewPage>("GET", "/pulls", q),
    compare: (
      r: string,
      q: { base: string; head: string; page?: number; hl?: 1; path?: string },
    ) => call<Compare>("GET", `${repo(r)}/compare`, q),
    /** History of a file or directory; `next` is the cursor for the following page. */
    history: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        limit?: number | undefined;
        cursor?: string | undefined;
      },
    ): Promise<HistoryPage> => {
      const { data, headers } = await send<Commit[]>(
        "GET",
        `${repo(r)}/commits`,
        q,
      );
      const link = /<([^>]+)>;\s*rel="next"/.exec(
        headers.get("link") ?? "",
      )?.[1];
      return {
        commits: data,
        next: given(link)
          ? new URL(link, "http://x").searchParams.get("cursor")
          : null,
      };
    },
    /** Everyone who holds a role on a repository, from every source (GitHub's collaborators with
     *  affiliation=all, plus our `sources`): a page by login, and `after` for the next from its Link. One call. */
    people: async (
      r: string,
      q: { after?: string; per_page?: number } = {},
    ): Promise<{ items: unknown[]; next: string | null; trimmed: boolean }> => {
      const { data, headers } = await send<unknown[] | null>(
        "GET",
        `${v3(r)}/collaborators`,
        {
          affiliation: "all",
          per_page: q.per_page ?? 100,
          ...(given(q.after) ? { after: q.after } : {}),
        },
      );
      const link = /<([^>]+)>;\s*rel="next"/.exec(
        headers.get("link") ?? "",
      )?.[1];
      // Trimmed: a reader outside the owning org sees direct grants, the owner and admins, not the org's members and teams.
      return {
        items: data ?? [],
        next: given(link)
          ? new URL(link, "http://x").searchParams.get("after")
          : null,
        trimmed: headers.get("x-githost-members") === "trimmed",
      };
    },
    blame: (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        ranges?: string | undefined;
      },
    ) => call<Blame>("GET", `${repo(r)}/blame`, q),
    branches: (r: string, q: { page?: number; per_page?: number } = {}) =>
      call<Branches>("GET", `${repo(r)}/branches`, q),
    /** A page of tags, newest first, each with its release (one call). */
    tags: (r: string, q: { page?: number; per_page?: number } = {}) =>
      call<Tags>("GET", `${repo(r)}/tags`, q),
    /** A page of releases, newest first (drafts for writers), notes rendered (`body_html`). */
    releases: (r: string, q: { page?: number; per_page?: number } = {}) =>
      list<Release>(`${v3(r)}/releases`, q, HTML_JSON),
    /** One release by its tag (writers also find drafts), notes rendered. */
    releaseByTag: (r: string, tag: string) =>
      call<Release>(
        "GET",
        `${v3(r)}/releases/tags/${tag.split("/").map(seg).join("/")}`,
        undefined,
        undefined,
        HTML_JSON,
      ),

    /** Who works in the viewer's space, or with `org` in that org's (its members only). */
    agents: (org?: string) =>
      call<Principal[]>("GET", "/agents", given(org) ? { org } : undefined),
    /**
     * A page of the identities the caller can see (or an org's), from after `after`; `next` is the
     * next page's `after`, null on the last. One call.
     */
    agentsPage: async (
      org?: string,
      after?: string,
    ): Promise<{ items: Principal[]; next: string | null }> => {
      const { data, headers } = await send<Principal[] | null>(
        "GET",
        "/agents",
        {
          ...(given(org) ? { org } : {}),
          ...(after !== undefined && after !== "" ? { after } : {}),
        },
      );
      const m = /<([^>]*)>; rel="next"/.exec(headers.get("link") ?? "");
      const next =
        m !== null
          ? new URL(m[1]!, "http://x").searchParams.get("after")
          : null;
      return { items: data ?? [], next };
    },
    /** Rotate: a new token, the old one and every session end at once (admin, or oneself). */
    rotateToken: (name: string) =>
      call<{ name: string; token: string }>(
        "POST",
        `/principals/${seg(name)}/token`,
      ),
    /** Revoke: no token works for `name` any more; its history stays (admin). */
    revokeToken: (name: string) =>
      call<void>("DELETE", `/principals/${seg(name)}/token`),
    agent: (name: string) => call<Principal>("GET", `/agents/${seg(name)}`),
    activity: (
      name: string,
      q: {
        after?: string;
        limit?: number;
        last?: number;
        before?: string;
      } = {},
    ) =>
      call<EventPage>("GET", `/agents/${seg(name)}/activity`, {
        types: SHOWN_TYPES,
        ...q,
      }),
    events: (
      q: {
        after?: string;
        limit?: number;
        last?: number;
        /** With `last`: the newest before this event id (ours). */
        before?: string;
        repo?: string;
        types?: string;
      } = {},
    ) => call<EventPage>("GET", "/events", { types: SHOWN_TYPES, ...q }),
  };
}

export type Api = ReturnType<typeof api>;
