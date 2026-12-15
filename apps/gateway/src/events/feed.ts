// The feed's and the cross-repository reads' shared shapes and helpers: who asks (Reader), what a
// list row and a feed event look like, how an event becomes a slim feed row, and the windows. The
// Tenant DOs (src/tenant.ts) hold and read them (the Index DO kept them before v0.2.0).

import type { ReviewRow } from "../repo";
import type { HeadChecks } from "../pulls/checks";
import { isJsonObject, type Json, type JsonObject } from "../json";
import type { RepoEvent } from "./emit";

/** Who is asking: today's principal (name, admin). */
export interface Reader {
  name: string;
  admin: boolean;
  /** A fine-grained token's repository list (lowercased handles): nothing outside it, whatever the reach. `[]` reads nothing. */
  repos: string[] | "all";
  /** An agent's grant's repositories, by id (V2): nothing outside them either. `[]` reads nothing. */
  grant: number[] | "all";
  /** The reader's home tenant (src/events/tenant-reads.ts homeOf): undefined when the credential doesn't say. */
  home: number | undefined;
}

export interface RepoSummaryRow {
  head: string | null;
  refs: number;
  updatedAt: number | null;
  lastPush: { agent: string; ref: string; at: number } | null;
  openReviews: number;
  /**
   * The repository's description (PATCH /repos/:o/:r): the Repo DO's, and the Tenant index's
   * copy (at most MAX_REPO_DESCRIPTION characters) in the repository lists.
   */
  description?: string | null | undefined;
  /** The parent's id when the repository is a fork (the Repo DO's own summary only). */
  parentId?: number | null | undefined;
}

export type RepoListItem = Omit<RepoSummaryRow, "head" | "lastPush"> & {
  name: string;
  /** The directory's id (null until an event carrying it reached the index). */
  id: number | null;
  role: string;
  createdAt: number;
  defaultBranch: string | null;
  lastPush: RepoSummaryRow["lastPush"];
};

/** A review as the index holds it: the row, the latest verdict per reviewer on the current
 * revision, and the last known mergeability and size (null until something computed them). */
export type IndexedReview = ReviewRow & {
  verdicts: {
    by: string;
    byKind: string;
    verdict: "approve" | "reject";
    revision: number;
    at: number;
  }[];
  commentCount: number;
  /** A draft pull request. Rows indexed before it was carried have none: read as not a draft
   * (collab migration 6 sent every draft again). */
  draft?: boolean;
  /** "clean", "fast-forward", "conflict", "unknown" (its check is pending), or "error" (its check failed on its last try). */
  mergeable: string;
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
  /** With mergeable "error": when the check gave up (ms). */
  checkFailedAt?: number | undefined;
  /** The head's checks (pulls/checks.ts): null when nothing reported and nothing is required. */
  checks?: HeadChecks;
};

export interface EventQuery {
  after: number;
  limit: number;
  repo?: string | undefined;
  agent?: string | undefined;
  /** Undefined: every type; never empty. */
  types?: string[] | undefined;
  /** The newest `last` matching events (oldest first) instead of paging from `after`; never 0. */
  last?: number | undefined;
  /** With `last`: only events before this sequence number (ours: Activity's Older pages). */
  before?: number | undefined;
  /** Long-poll: seconds to hold the request if nothing matches yet. */
  wait?: number | undefined;
}

export interface OutEvent {
  id: number;
  cursor: string;
  at: number;
  repo: string;
  agent: string;
  /** The actor's account id (null on rows from before it was kept, and for the built-in administrator). */
  agent_id: number | null;
  kind: string;
  type: string;
  /** The row's data (feedRow, slimmed in the tenant's index): JSON, so the Tenant DO can return it. */
  [k: string]: Json | undefined;
}

/**
 * Types the feed leaves out: access changes, duplicates of `push`, and CI's per-job and per-check
 * churn (webhooks get those; the feed keeps `workflow_run`).
 */
export const NOT_IN_FEED = new Set([
  "repository",
  "member",
  "create",
  "delete",
  "workflow_job",
  "check_run",
  "check_suite",
  "status",
  // A mergeability check's step (pulls/mergeable.ts): the host's own bookkeeping.
  "collab.mergeable",
  // An event's further participants (events/emit.ts notifyParts): notify's alone.
  "githost.notify_part",
]);

/**
 * How the feed (`/api/events`, `/api/repos/:r/events`) shows an envelope: `push` is today's
 * `ref.updated`; every other type keeps its name, with `action`, the payload's fields and
 * `notify` flattened into the data, as collab's events read before the outbox.
 */
export function feedRow(
  ev: RepoEvent,
): { type: string; data: JsonObject } | null {
  if (NOT_IN_FEED.has(ev.type)) return null;
  const p = ev.payload;
  if (ev.type === "push") {
    // Ours (provenance): for whom, and the push's sessions (option, trailers ≤20).
    const pv = isJsonObject(p.provenance) ? p.provenance : undefined;
    const prov =
      pv !== undefined
        ? {
            on_behalf_of: pv.on_behalf_of ?? null,
            session: pv.session ?? null,
            sessions: pv.sessions ?? [],
            ...(pv.sessions_truncated === true
              ? { sessions_truncated: true }
              : {}),
          }
        : {};
    return {
      type: "ref.updated",
      data: {
        ref: p.ref,
        old: p.before,
        new: p.after,
        reason: p.reason ?? "push",
        ...prov,
      },
    };
  }
  let payload = p;
  if (ev.type === "workflow_run") {
    const r = isJsonObject(p.workflow_run) ? p.workflow_run : {};
    payload = {
      workflow_run: {
        id: r.id,
        name: r.name,
        head_branch: r.head_branch,
        head_sha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
      },
    };
  }
  return {
    type: ev.type,
    data: {
      ...(ev.action !== null && ev.action !== "" ? { action: ev.action } : {}),
      ...payload,
      ...(ev.notify !== undefined ? { notify: ev.notify } : {}),
    },
  };
}

/** A feed row's text fields are cut to this many characters (the full payload is the repository's). */
export const FEED_TEXT = 280;
/** What a nested object keeps in a feed row: who or what it is, not its content. */
const IDENTITY = new Set([
  "id",
  "number",
  "login",
  "name",
  "full_name",
  "tag_name",
  "title",
  "state",
  "merged",
  "status",
  "conclusion",
  "url",
  "reason",
  "type",
  "sha",
  "ref",
  "head_branch",
  "head_sha",
  "at",
]);
/** Participants a feed row's `notify` keeps (the inbox has them all). */
export const FEED_PARTICIPANTS = 20;
/** Items a feed row's list keeps: the first FEED_LIST - 1 and the last. */
export const FEED_LIST = 5;

const cut = (v: Json): Json =>
  typeof v === "string" && v.length > FEED_TEXT
    ? v.slice(0, FEED_TEXT - 1) + "…"
    : v;
/** An object's identity fields, in its own key order; `depth` more levels of objects so reduced. */
const identityOf = (o: JsonObject, depth: number): JsonObject => {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || Array.isArray(v)) continue;
    if (!isJsonObject(v)) {
      if (IDENTITY.has(k)) out[k] = cut(v);
    } else if (depth > 0) {
      const inner = identityOf(v, depth - 1);
      if (Object.keys(inner).length > 0) out[k] = inner;
    }
  }
  return out;
};
/** A value as a feed row keeps it: an object by its identity (identityOf), text cut. */
const identity = (v: Json): Json =>
  isJsonObject(v) ? identityOf(v, 1) : cut(v);
const ends = <T>(a: T[]): T[] =>
  a.length > FEED_LIST ? [...a.slice(0, FEED_LIST - 1), ...a.slice(-1)] : a;

/**
 * A feed row's data, slim (~300 B; the storage audit, program reads.md): the global feed says who
 * did what where, and the repository keeps the payload (GET /repos/:o/:r/events reads the Repo
 * DO). Top-level scalars stay (text cut to FEED_TEXT), nested objects keep their identity fields
 * (and their objects', one level down), lists FEED_LIST items so reduced (the first ones and the
 * last), and `notify` its first FEED_PARTICIPANTS participants and its subject's identity.
 */
export function slimData(data: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === "notify") {
      const n = isJsonObject(v) ? v : null;
      const ps = Array.isArray(n?.participants) ? n.participants : [];
      out.notify = {
        participants: ps.slice(0, FEED_PARTICIPANTS).map((p) => {
          const o = isJsonObject(p) ? p : {};
          return { login: o.login, reason: o.reason };
        }),
        ...(isJsonObject(n?.subject) ? { subject: identity(n.subject) } : {}),
      };
    } else if (Array.isArray(v)) out[k] = ends(v).map((x) => identity(x));
    else out[k] = v === undefined ? v : identity(v);
  }
  return out;
}

/** Collaborator roles (GitHub's, or the old ones) as the index and `/api/*` name them. */
export function legacyRole(
  r: string | null,
): "reader" | "writer" | "admin" | null {
  // An empty role, as old rows hold it, is none.
  if (r === null || r === "") return null;
  if (r === "admin") return "admin";
  return r === "read" || r === "pull" || r === "triage" || r === "reader"
    ? "reader"
    : "writer";
}

/** Teams one event may mention, and members one team mention reaches (the notify consumer caps recipients at 50 anyway). */
export const MAX_TEAMS = 10;
export const TEAM_MEMBERS = 50;

/** `readersOf`'s answer: readers by repository, `behind` repositories, and expanded team mentions. */
// Bare `?:`: the index signature's string[] can't admit an explicit undefined.
export type Readers = Record<string, string[]> & {
  behind?: string[];
  /** Mentioned teams' readable members, by teamKey(repo, after) and team: one page each. */
  teams?: Record<string, Record<string, string[]>>;
  /** A team with members past its page: the page's last member (lowercased), by the same keys. */
  teamCuts?: Record<string, Record<string, string>>;
};

/** Readers' key for one page of a repository's mentioned teams (Tenant.readersOf `after`). */
export const teamKey = (repo: string, after: string | undefined) =>
  after === undefined || after === "" ? repo : `${repo}\t${after}`;

/** How long the feed keeps an event, and the index a closed review (the storage audit, program reads.md). */
export const FEED_KEEP_MS = 90 * 86_400_000;
/** Rows one retention pass deletes (their mirror deletes are one drain page). */
export const FEED_PRUNE_PAGE = 500;
