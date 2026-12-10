// Typed client for the gateway's JSON API (docs/API.md). The UI reads and writes only through
// this. On the server it goes through the API service binding with the signed-in person's
// session as a bearer token; in the browser (islands) it uses same-origin fetch and the cookie.
import { env } from "cloudflare:workers";
import type { Budget } from "../../../gateway/src/budget";

export type Kind = "agent" | "human" | "admin";
export type Role = "reader" | "writer" | "admin";

export interface Me { name: string; kind: Kind; admin: boolean }
export interface Session { session: string; expiresAt: number; me: Me }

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
export interface Grant { name: string; kind: Kind; role: Role; refs: string[] | null }
/** GitHub's repository permissions for the viewer (platform; optional until it ships). */
export interface RepoPermissions { admin: boolean; maintain: boolean; push: boolean; triage: boolean; pull: boolean }
export interface RepoDetail {
  /** What the viewer may do (platform adds it; until then lib/can.ts falls back to role). */
  permissions?: RepoPermissions;
  name: string;
  url: string;
  role: Role;
  defaultBranch: string | null;
  createdAt: number;
  protected: string[];
  grants: Grant[];
}
export interface Ref {
  name: string;
  oid: string;
  peeled: string | null;
  protected: boolean;
  /** Whether the viewer may push to this ref directly (platform; optional until it ships). */
  viewerCanPush?: boolean;
}
export interface LogEntry {
  seq: number;
  agent: string;
  kind: Kind;
  ref: string;
  old: string;
  new: string;
  at: number;
  reason: "push" | "merge" | "review";
}
export interface Signature { name: string; email: string; at: number }
export interface Commit {
  oid: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  message: string;
  pushedBy: { agent: string; at: number } | null;
}
export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string | null;
}
export interface CommitDetail extends Commit { files: DiffFile[] }
export interface TreeEntry {
  name: string;
  path: string;
  type: "tree" | "blob" | "commit";
  mode: string;
  oid: string;
  size: number | null;
}
export interface Tree { ref: string; commit: string; path: string; entries: TreeEntry[] }
export interface Blob {
  path: string;
  oid: string;
  size: number;
  binary: boolean;
  content: string | null;
  encoding: "utf-8" | "base64";
}

export type ReviewState = "open" | "approved" | "rejected" | "merged";
export type Mergeable = "clean" | "fast-forward" | "conflict" | "unknown";
export interface Review {
  id: number | string;
  title: string;
  description: string;
  source: string;
  target: string;
  topic: string | null;
  author: string;
  authorKind: Kind;
  state: ReviewState;
  head: string;
  base: string | null;
  revision: number;
  mergeable: Mergeable;
  conflicts: string[] | null;
  mergedOid: string | null;
  mergedBy: string | null;
  createdAt: number;
  updatedAt: number;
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
export interface Revision { revision: number; head: string; base: string | null; by: string; at: number }
export interface ReviewDetail extends Review {
  commits: Commit[];
  files: DiffFile[];
  revisions: Revision[];
  comments: Comment[];
  verdicts: Verdict[];
}
/** A review in the cross-repository index (`GET /api/reviews`). */
export interface IndexedReview extends Review {
  repo: string;
  role?: Role;
  verdicts: Omit<Verdict, "body">[];
  commentCount: number;
  size: { files: number; additions: number; deletions: number } | null;
}
export interface ReviewPage { reviews: IndexedReview[]; cursor: string | null }
export interface Principal {
  name: string;
  kind: Kind;
  createdAt: number;
  repos: { name: string; role: Role }[];
  revoked?: boolean;
  admin?: boolean;
}

interface EventBase { id: string | number; cursor: string; at: number; repo: string; agent: string; kind: Kind }
export type GitEvent = EventBase &
  (
    | { type: "ref.updated"; ref: string; old: string; new: string; reason: LogEntry["reason"] }
    | { type: "review.opened"; review: Review["id"]; title: string; target: string; head: string }
    | { type: "review.updated"; review: Review["id"]; head: string; revision: number }
    | { type: "review.commented"; review: Review["id"]; comment: Comment["id"]; body: string; path: string | null; line: number | null }
    | { type: "review.verdict"; review: Review["id"]; verdict: Verdict["verdict"]; body: string | null }
    | { type: "review.merged"; review: Review["id"]; mergedOid: string; method: "fast-forward" | "merge"; target: string }
  );
export interface EventPage { events: GitEvent[]; cursor: string }
/** The feed also carries issue and pull request events (issues, pull_request, …); the UI asks for the types it renders. */
export const SHOWN_TYPES = "ref.updated,review.opened,review.updated,review.commented,review.verdict,review.merged";

/** `GET /api/v3/search/code` with text matches: GitHub's /search/code shape (docs/API.md). */
export interface CodeSearch {
  total_count: number;
  incomplete_results: boolean;
  items: {
    name: string;
    path: string;
    sha: string;
    html_url: string;
    score: number;
    language: string | null;
    repository: { name: string; full_name: string; html_url: string };
    text_matches?: { fragment: string; line?: number; matches: { text: string; indices: [number, number] }[] }[];
  }[];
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

type Query = Record<string, string | number | undefined | null>;

function qs(q: Query = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

const seg = encodeURIComponent;

/**
 * A client acting as whoever holds `session` (or nobody). Each call is a subrequest of this
 * Worker invocation, counted against `budget` (one per request; see middleware.ts).
 */
export function api(session?: string | null, budget?: Budget) {
  async function call<T>(method: string, path: string, query?: Query, body?: unknown, accept = "application/json"): Promise<T> {
    budget?.spend(`API ${method} ${path}`);
    const headers = new Headers({ accept });
    if (session) headers.set("authorization", `Bearer ${session}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`http://gateway/api${path}${qs(query)}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let res: Response;
    try {
      res = await env.API.fetch(req);
    } catch (e) {
      throw new ApiError(502, `the API is unreachable (${(e as Error).message})`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const obj = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      const msg = typeof obj.error === "string" ? obj.error : typeof obj.message === "string" ? obj.message : `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, obj);
    }
    return data as T;
  }

  const repo = (r: string) => `/repos/${seg(r)}`;
  return {
    signIn: (name: string, token: string) => call<Session>("POST", "/session", undefined, { name, token }),
    signOut: () => call<void>("DELETE", "/session"),
    me: () => call<Me>("GET", "/me"),
    /** A GitHub-shaped read from /api/v3 (lib/orgs.ts and other adapters own the shapes). */
    v3: <T>(path: string) => call<T>("GET", `/v3${path}`),
    /** Platform's unread count for the header (GET /api/v3/notifications/count). */
    unreadCount: () => call<{ unread: number }>("GET", "/v3/notifications/count"),

    repos: () => call<RepoSummary[]>("GET", "/repos"),
    /** Code search (`GET /api/v3/search/code`), with text matches. */
    searchCode: (q: { q: string; page?: number; per_page?: number }) =>
      call<CodeSearch>("GET", "/v3/search/code", q, undefined, "application/vnd.github.text-match+json"),
    repo: (r: string) => call<RepoDetail>("GET", repo(r)),
    refs: (r: string) => call<Ref[]>("GET", `${repo(r)}/refs`),
    log: (r: string, q: { limit?: number; before?: number } = {}) => call<LogEntry[]>("GET", `${repo(r)}/log`, q),
    commits: (r: string, q: { ref?: string; limit?: number; after?: string } = {}) =>
      call<Commit[]>("GET", `${repo(r)}/commits`, q),
    commit: (r: string, oid: string) => call<CommitDetail>("GET", `${repo(r)}/commits/${seg(oid)}`),
    tree: (r: string, q: { ref?: string; path?: string }) => call<Tree>("GET", `${repo(r)}/tree`, q),
    blob: (r: string, q: { ref?: string; path: string }) => call<Blob>("GET", `${repo(r)}/blob`, q),

    reviews: (r: string, q: { state?: string; limit?: number; before?: string } = {}) =>
      call<Review[]>("GET", `${repo(r)}/reviews`, q),
    /** Reviews across every repository the caller reads: one page (limit ≤ 100), `cursor` for the next. */
    reviewIndex: (q: { state?: string; order?: "recent" | "waiting"; limit?: number; after?: string; repo?: string } = {}) =>
      call<ReviewPage>("GET", "/reviews", q),
    compare: (r: string, q: { base: string; head: string }) =>
      call<{ base: string; head: string; mergeBase: string | null; files: DiffFile[] }>("GET", `${repo(r)}/compare`, q),
    review: (r: string, id: string) => call<ReviewDetail>("GET", `${repo(r)}/reviews/${seg(id)}`),
    comment: (r: string, id: string, c: { body: string; path?: string; line?: number }) =>
      call<Comment>("POST", `${repo(r)}/reviews/${seg(id)}/comments`, undefined, c),
    verdict: (r: string, id: string, v: { verdict: "approve" | "reject"; body?: string }) =>
      call<{ verdict: Verdict; review: Review }>("POST", `${repo(r)}/reviews/${seg(id)}/verdicts`, undefined, v),
    merge: (r: string, id: string, message?: string) =>
      call<{ mergedOid: string; method: string; review: Review }>(
        "POST",
        `${repo(r)}/reviews/${seg(id)}/merge`,
        undefined,
        message ? { message } : {},
      ),

    agents: () => call<Principal[]>("GET", "/agents"),
    /** Rotate: a new token, the old one and every session end at once (admin, or oneself). */
    rotateToken: (name: string) => call<{ name: string; token: string }>("POST", `/principals/${seg(name)}/token`),
    /** Revoke: no token works for `name` any more; its history stays (admin). */
    revokeToken: (name: string) => call<void>("DELETE", `/principals/${seg(name)}/token`),
    agent: (name: string) => call<Principal>("GET", `/agents/${seg(name)}`),
    activity: (name: string, q: { after?: string; limit?: number; last?: number } = {}) =>
      call<EventPage>("GET", `/agents/${seg(name)}/activity`, { types: SHOWN_TYPES, ...q }),
    events: (q: { after?: string; limit?: number; last?: number; repo?: string; types?: string } = {}) =>
      call<EventPage>("GET", "/events", { types: SHOWN_TYPES, ...q }),
  };
}

export type Api = ReturnType<typeof api>;
