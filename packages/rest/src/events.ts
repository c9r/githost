// Two reads of the feed. `feed` is ours (docs/api/events.md): everything the caller reads, or one
// repository's or one actor's, with a cursor to follow it by. `listRepoEvents` is GitHub's.
//
// A repository's events (docs/api/v3.md): GitHub's `GET /repos/:owner/:repo/events`, newest first,
// from repo's merged reads of the owner's feed (`GET /reads/events` with the repository's id, on the
// caller's seal). Each feed kind becomes GitHub's event type with a payload of what the feed keeps:
// the action, the number and title, a push's ref and tips, a review's state. A kind GitHub has no
// event for (a thread resolved, a label made) isn't listed. As main answered: none older than 90
// days, and the Repo decides who reads the repository (its not-found covers one the caller can't).
//
// Subrequests: the repository (1), Repo's GET / for who may read it (1), the reads (1), the actors'
// names (1).

import {
  accountsByLogins,
  agentsByLogins,
  repoAndLogins,
  repoByName,
  type DirectoryRepo,
} from "@githost/directory/read";
import { repoApiUrl } from "@githost/github-shapes/people";
import { repoHtmlUrl } from "@githost/github-shapes/repos";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import {
  events as readEvents,
  type EventsAnswer,
  type MergedEvent,
} from "@githost/repo/reads";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import { cursorOf, keyOf, limitOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listRepoEvents: 4,
  feed: 4,
} as const;

/** GitHub's window: no event older than 90 days is listed. */
export const EVENTS_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/** A pull request's actions GitHub's PullRequestEvent names as the feed does. */
const PULL_ACTIONS = new Set([
  "opened",
  "closed",
  "reopened",
  "edited",
  "assigned",
  "unassigned",
  "labeled",
  "unlabeled",
  "review_requested",
  "review_request_removed",
  "ready_for_review",
  "locked",
  "unlocked",
]);

/** An issue's actions GitHub's IssuesEvent names as the feed does. */
const ISSUE_ACTIONS = new Set([
  "opened",
  "closed",
  "reopened",
  "edited",
  "assigned",
  "unassigned",
  "labeled",
  "unlabeled",
  "locked",
  "unlocked",
]);

const ZERO = /^0+$/;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : null;

/**
 * A comment's or review's opening words, as the feed keeps them (repo's events/excerpt.ts: `{text,
 * truncated}`, at most 280 characters), an ellipsis where the body went on.
 */
function excerpt(v: unknown): string | null {
  if (typeof v !== "object" || v === null || !("text" in v)) return null;
  const text = str(v.text);
  return text !== null && "truncated" in v && v.truncated === true
    ? text + "…"
    : text;
}

/** What a shape needs: the repository's names and URLs, and an actor's account. */
interface EventShaping {
  readonly origin: string;
  readonly repo: DirectoryRepo;
  readonly people: (id: number) => Account;
}

/** The issue or pull request an event is about, as its payload names it. */
function aboutOf(
  s: EventShaping,
  e: MergedEvent,
  pull: boolean,
): {
  readonly number: number;
  readonly object: Record<string, unknown>;
} | null {
  const p = e.payload;
  const number =
    num(p["issue"]) ??
    num(p["pull"]) ??
    (e.subject === null ? null : num(Number(e.subject.id)));
  if (number === null) return null;
  const api = repoApiUrl(s.origin, {
    id: s.repo.id,
    owner: s.repo.owner,
    name: s.repo.name,
  });
  const html = repoHtmlUrl(s.origin, s.repo.owner, s.repo.name);
  return {
    number,
    object: {
      number,
      title: e.title ?? "",
      url: api + (pull ? "/pulls/" : "/issues/") + String(number),
      html_url: html + (pull ? "/pull/" : "/issues/") + String(number),
    },
  };
}

/** A feed event as GitHub's type and payload; null for a kind GitHub has no event for. */
function typed(
  s: EventShaping,
  e: MergedEvent,
): { readonly type: string; readonly payload: Record<string, unknown> } | null {
  const p = e.payload;
  const [area, action] = e.kind.split(".", 2);
  if (e.kind === "refs.pushed") {
    const ref = str(p["ref"]);
    // Null where the repository took the commit back and the reader can't write there (the feed's).
    const before = p["old"] === null ? null : str(p["old"]);
    const head = p["new"] === null ? null : str(p["new"]);
    if (ref === null || p["old"] === undefined || p["new"] === undefined)
      return null;
    const tag = ref.startsWith("refs/tags/");
    const short = ref.replace(/^refs\/(heads|tags)\//, "");
    if (before !== null && ZERO.test(before))
      return {
        type: "CreateEvent",
        payload: { ref: short, ref_type: tag ? "tag" : "branch" },
      };
    if (head !== null && ZERO.test(head))
      return {
        type: "DeleteEvent",
        payload: { ref: short, ref_type: tag ? "tag" : "branch" },
      };
    return {
      type: "PushEvent",
      payload: { push_id: e.seq, ref, head, before },
    };
  }
  if (area === "pulls" && action !== undefined) {
    const about = aboutOf(s, e, true);
    if (about === null) return null;
    const pull = { number: about.number, pull_request: about.object };
    // A merge is GitHub's one PullRequestEvent `closed` with `merged` true: the pull's closing says
    // merged and names the merge's commit, and pulls.merged beside it is githost's own.
    if (action === "merged") return null;
    if (action === "closed" && p["merged"] === true)
      return {
        type: "PullRequestEvent",
        payload: {
          action: "closed",
          ...pull,
          pull_request: {
            ...about.object,
            merged: true,
            merge_commit_sha: str(p["commitOid"]),
          },
        },
      };
    if (action === "synchronized")
      return {
        type: "PullRequestEvent",
        payload: { action: "synchronize", ...pull },
      };
    if (action === "review_submitted") {
      const state = str(p["state"]);
      if (state === null) return null;
      return {
        type: "PullRequestReviewEvent",
        payload: {
          action: "created",
          review: { state: state.toLowerCase(), body: excerpt(p["excerpt"]) },
          pull_request: about.object,
        },
      };
    }
    if (action === "review_comment_created")
      return {
        type: "PullRequestReviewCommentEvent",
        payload: {
          action: "created",
          comment: {
            path: str(p["path"]),
            line: num(p["line"]),
            body: excerpt(p["excerpt"]),
          },
          pull_request: about.object,
        },
      };
    if (PULL_ACTIONS.has(action))
      return { type: "PullRequestEvent", payload: { action, ...pull } };
    return null;
  }
  if (area === "issues" && action !== undefined) {
    if (action === "comment_created") {
      const about = aboutOf(s, e, p["isPull"] === true);
      if (about === null) return null;
      return {
        type: "IssueCommentEvent",
        payload: {
          action: "created",
          issue: about.object,
          comment: { body: excerpt(p["excerpt"]) },
        },
      };
    }
    if (!ISSUE_ACTIONS.has(action)) return null;
    const about = aboutOf(s, e, false);
    if (about === null) return null;
    return { type: "IssuesEvent", payload: { action, issue: about.object } };
  }
  if (e.kind === "releases.published")
    return {
      type: "ReleaseEvent",
      payload: {
        action: "published",
        release: { id: num(p["releaseId"]), tag_name: str(p["tag"]) },
      },
    };
  return null;
}

/** An event's own fields, whatever its type: its id, actor, repository, and time. */
function envelope(s: EventShaping, e: MergedEvent) {
  const actor =
    e.actorId === null ? null : simpleUser(s.origin, s.people(e.actorId));
  return {
    id: String(e.tenantId) + ":" + String(e.seq),
    actor:
      actor === null
        ? null
        : {
            id: actor.id,
            login: actor.login,
            display_login: actor.login,
            gravatar_id: "",
            url: actor.url,
            avatar_url: actor.avatar_url,
          },
    repo: {
      id: s.repo.id,
      name: s.repo.owner + "/" + s.repo.name,
      url: repoApiUrl(s.origin, {
        id: s.repo.id,
        owner: s.repo.owner,
        name: s.repo.name,
      }),
    },
    created_at: new Date(e.at).toISOString(),
  };
}

/** GitHub's event; `isPublic`: whether anyone reads its repository. Null for a kind GitHub has none for. */
function eventShape(s: EventShaping, e: MergedEvent, isPublic: boolean) {
  const t = typed(s, e);
  return t === null ? null : { ...envelope(s, e), ...t, public: isPublic };
}

// ---- the feed ----

/** Issue and pull request changes GitHub's events leave out, and the feed gives as `issues.…` and `pulls.…`. */
const OUR_ITEM_KINDS = new Set([
  "issues.renamed",
  "issues.milestoned",
  "issues.demilestoned",
  "issues.restored",
  "issues.comment_edited",
  "issues.comment_deleted",
  "issues.comment_restored",
  "pulls.renamed",
  "pulls.milestoned",
  "pulls.demilestoned",
  "pulls.restored",
  "pulls.converted_to_draft",
  "pulls.base_changed",
  "pulls.review_dismissed",
  "pulls.review_comment_edited",
  "pulls.review_comment_deleted",
  "pulls.thread_resolved",
  "pulls.thread_unresolved",
  "merge.auto_merge_enabled",
  "merge.auto_merge_disabled",
  "merge.auto_merge_refused",
  "merge_queue.added",
  "merge_queue.removed",
]);

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];

/**
 * A kind GitHub has no event for that a program follows its work by, under githost's own name for
 * it, with named fields only: a payload is Repo's, and holds account ids and whom it told. Null for
 * the rest (docs/api/events.md lists what's left out: a draft release, a webhook, a branch rule and
 * the like, which not everyone who reads the repository may see).
 */
function ours(
  s: EventShaping,
  e: MergedEvent,
): { readonly type: string; readonly payload: Record<string, unknown> } | null {
  const p = e.payload;
  const type = e.kind;
  if (OUR_ITEM_KINDS.has(type)) {
    const pull = !type.startsWith("issues.") || p["isPull"] === true;
    // A comment's subject is the comment: only its payload names the item.
    const named = num(p["issue"]) ?? num(p["pull"]);
    if (named === null && e.subject?.kind !== (pull ? "pull" : "issue"))
      return null;
    const about = aboutOf(s, e, pull);
    if (about === null) return null;
    const reason = str(p["reason"]);
    return {
      type,
      payload: {
        number: about.number,
        [pull ? "pull_request" : "issue"]: about.object,
        ...(reason === null ? {} : { reason }),
      },
    };
  }
  const [area] = type.split(".", 1);
  if (area === "runs")
    return {
      type,
      payload: {
        workflow_run: {
          id: num(Number(e.subject?.id)),
          workflow_id: num(p["workflowId"]),
          run_number: num(p["runNumber"]),
          run_attempt: num(p["attempt"]),
          head_sha: str(p["headOid"]),
          status: str(p["status"]),
          conclusion: str(p["conclusion"]),
        },
      },
    };
  if (type === "statuses.created")
    return {
      type,
      payload: {
        sha: str(p["oid"]),
        context: str(p["context"]),
        state: str(p["state"]),
      },
    };
  // Never its note: an event doesn't keep what someone wrote, and the decision has it.
  if (area === "decisions")
    return {
      type,
      payload: {
        decision: num(p["decision"]),
        kind: str(p["kind"]),
        subject: e.subject,
        outcome: str(p["outcome"]),
      },
    };
  if (type === "overlap.found")
    return {
      type,
      payload: {
        ref: str(p["ref"]),
        other_ref: str(p["otherRef"]),
        paths: strings(p["paths"]),
        paths_total: num(p["pathsTotal"]),
        pull: num(p["pull"]),
        other_pull: num(p["otherPull"]),
        more: num(p["more"]),
      },
    };
  // A session attached to commits by API (docs/api/provenance.md): which, never its words.
  if (type === "provenance.session_attached")
    return {
      type,
      payload: {
        session: str(p["session"]),
        commits: strings(p["commits"]),
      },
    };
  if (type === "record.file_changed")
    return {
      type,
      payload: {
        path: str(p["path"]),
        number: num(p["number"]),
        title: str(p["title"]),
      },
    };
  return null;
}

/** An event of the feed: GitHub's type and payload where it has one, else ours; null for neither. */
function feedShape(s: EventShaping, e: MergedEvent) {
  const t = typed(s, e) ?? ours(s, e);
  return t === null ? null : { ...envelope(s, e), ...t };
}

/** The permissions the events given here ask for (repo's event-permissions.ts): the rest, no event is given for anyway. */
const SHAPED: ReadonlySet<string> = new Set([
  "actions",
  "checks",
  "contents",
  "issues",
  "pull_requests",
]);

/** The longest a read waits for something new, in seconds: the merged reads' own limit. */
export const FEED_MAX_WAIT_S = 25;

export interface FeedQuery {
  /** `owner/name`: this repository's events only. */
  readonly repo?: string | undefined;
  /** A login, or an agent's `owner/name`: what it did only. */
  readonly actor?: string | undefined;
  /** Follow from here: an answer's `cursor`. */
  readonly after?: string | undefined;
  /** Page back from here: an answer's `older`. Not with `after`. */
  readonly before?: string | undefined;
  /** With `after`: seconds to wait when nothing is new, at most FEED_MAX_WAIT_S. */
  readonly wait: number;
  readonly limit?: number | undefined;
}

export interface FeedAnswer {
  /** Oldest first. */
  readonly events: readonly NonNullable<ReturnType<typeof feedShape>>[];
  /** Pass as `after` to read what comes next; null on a page read with `before`. */
  readonly cursor: string | null;
  /** Pass as `before` for the events before these; null at the start of the feed, and with `after`. */
  readonly older: string | null;
  /** Owners this read left out, past the 16 one read covers. */
  readonly omitted?: number;
  /**
   * The permissions the caller's token or grant lacks, whose events aren't here except a public
   * repository's: so a short feed isn't taken for a quiet one.
   */
  readonly withheld?: readonly string[];
  /** Owners followed from now on: what happened there before isn't in `events`. */
  readonly joined?: readonly string[];
}

/** The feed's answer, or that the position asked for is past its window, and where to start again. */
export type FeedResult =
  | { readonly kind: "page"; readonly answer: FeedAnswer }
  | {
      readonly kind: "gone";
      readonly message: string;
      readonly cursor: string;
    };

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** The repository and the actor a query names, by id: 1 call, or 0 for neither. 404 for an unknown one. */
async function feedScope(
  deps: Deps,
  q: FeedQuery,
): Promise<{
  readonly repo: DirectoryRepo | undefined;
  readonly actorId: number | null;
}> {
  const actor = q.actor?.toLowerCase();
  if (q.repo === undefined) {
    if (actor === undefined) return { repo: undefined, actorId: null };
    const found = (
      actor.includes("/")
        ? await agentsByLogins(deps.directory, [actor])
        : await accountsByLogins(deps.directory, [actor])
    ).get(actor);
    if (found === undefined) throw notFound();
    return { repo: undefined, actorId: found.id };
  }
  const [owner = "", name = "", ...rest] = q.repo.split("/");
  if (owner === "" || name === "" || rest.length > 0)
    throw refused("repo must be owner/name");
  const found = await repoAndLogins(
    deps.directory,
    owner,
    name,
    actor === undefined ? [] : [actor],
  );
  if (found.repo === undefined) throw notFound();
  if (actor === undefined) return { repo: found.repo, actorId: null };
  const who = found.accounts.get(actor) ?? found.agents.get(actor);
  if (who === undefined) throw notFound();
  return { repo: found.repo, actorId: who.id };
}

/** `cursor` in an answer a program follows by: a first page a source failed has none, so it's asked again. */
function tailOf(answer: EventsAnswer): string {
  if (answer.tail === null)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Part of the feed didn't answer. Ask again.",
      retryAfter: 1,
    });
  return answer.tail;
}

/**
 * `GET /api/events`: what happened in the repositories the caller reads, oldest first. Without
 * `after`, the newest `limit`, and the cursor to follow from; with it, what came since, waiting up to
 * `wait` seconds when nothing has. Every event is ranked for the caller as they stand at this read,
 * wherever the cursor is from, so a repository they've lost shows nothing, and a token or grant
 * shows only what its permissions would on the event's own page. 4 calls: the repository
 * and the actor by name (1), Repo for who reads that repository (1), the reads (1), and the names a
 * page shows, or the feed's head when the position is gone (1).
 */
export async function feed(deps: Deps, q: FeedQuery): Promise<FeedResult> {
  const limit = limitOf({ limit: q.limit });
  if (q.after !== undefined && q.before !== undefined)
    throw refused("after and before don't go together");
  if (!Number.isInteger(q.wait) || q.wait < 0)
    throw refused("wait must be a whole number of seconds");
  if (q.repo === undefined && deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication, or repo= for a public repository",
    });
  const { repo, actorId } = await feedScope(deps, q);
  // Repo decides who reads it: its not-found answers one the caller can't see, or no longer can.
  if (repo !== undefined) await deps.repo.get({ repoId: repo.id });
  const ask = {
    cursor: q.before ?? null,
    limit,
    after: q.after ?? null,
    wait: q.after === undefined ? 0 : Math.min(q.wait, FEED_MAX_WAIT_S),
    repoId: repo?.id ?? null,
    actorId,
  };
  let answer: EventsAnswer;
  try {
    answer = await readEvents(deps.reads, ask);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 410) throw error;
    const head = await readEvents(deps.reads, {
      ...ask,
      cursor: null,
      after: null,
      wait: 0,
      limit: 1,
    });
    return {
      kind: "gone",
      message:
        "Some events after that position are no longer kept. Read the current state, then follow from this cursor.",
      cursor: tailOf(head),
    };
  }
  const cursor = q.before === undefined ? tailOf(answer) : null;
  const joined = answer.joined ?? [];
  const withheld = (answer.withheld ?? []).filter((p) => SHAPED.has(p));
  const names = await namesOf(
    deps,
    answer.events.map((e) => e.repoId),
    [
      ...answer.events.flatMap((e) => (e.actorId === null ? [] : [e.actorId])),
      ...joined,
    ],
  );
  const people = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const events = answer.events.flatMap((e) => {
    // Deleted since: the directory no longer names it.
    const of = names.repos.get(e.repoId);
    const shaped =
      of === undefined
        ? null
        : feedShape({ origin: deps.origin, repo: of, people }, e);
    return shaped === null ? [] : [shaped];
  });
  return {
    kind: "page",
    answer: {
      events: q.after === undefined ? events.toReversed() : events,
      cursor,
      older: answer.cursor,
      ...(answer.omitted === undefined ? {} : { omitted: answer.omitted }),
      ...(withheld.length === 0 ? {} : { withheld }),
      ...(joined.length === 0
        ? {}
        : { joined: joined.map((id) => people(id).login) }),
    },
  };
}

// ---- GitHub's ----

/**
 * `GET /repos/:owner/:repo/events`: a page of the repository's events, newest first, none older
 * than 90 days. 4 calls.
 */
export async function listRepoEvents(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
  now: number = Date.now(),
): Promise<Page<NonNullable<ReturnType<typeof eventShape>>>> {
  const limit = limitOf(q);
  const cursor = keyOf(q, "reads") ?? null;
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  // Repo decides who reads it: its not-found answers one the caller can't see.
  const view = await deps.repo.get({ repoId: repo.id });
  const isPublic = view.repo.visibility === "public";
  const answer = await readEvents(deps.reads, {
    cursor,
    limit,
    after: null,
    wait: 0,
    repoId: repo.id,
    actorId: null,
  });
  const since = now - EVENTS_WINDOW_MS;
  const recent = answer.events.filter((e) => e.at >= since);
  const names = await namesOf(
    deps,
    [],
    recent.flatMap((e) => (e.actorId === null ? [] : [e.actorId])),
  );
  const s: EventShaping = {
    origin: deps.origin,
    repo,
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
  const items = recent.flatMap((e) => {
    const shaped = eventShape(s, e, isPublic);
    return shaped === null ? [] : [shaped];
  });
  // Past the window, nothing older is listed: the page ends the list.
  const ended = recent.length < answer.events.length || answer.cursor === null;
  return {
    items,
    next: ended ? null : cursorOf("reads", answer.cursor),
  };
}
