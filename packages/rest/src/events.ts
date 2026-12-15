// A repository's events (docs/api/v3.md): GitHub's `GET /repos/:owner/:repo/events`, newest first,
// from repo's merged reads of the owner's feed (`GET /reads/events` with the repository's id, on the
// caller's seal). Each feed kind becomes GitHub's event type with a payload of what the feed keeps:
// the action, the number and title, a push's ref and tips, a review's state. A kind GitHub has no
// event for (a thread resolved, a label made) isn't listed. As main answered: none older than 90
// days, and the Repo decides who reads the repository (its not-found covers one the caller can't).
//
// Subrequests: the repository (1), Repo's GET / for who may read it (1), the reads (1), the actors'
// names (1).

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { repoApiUrl } from "@githost/github-shapes/people";
import { repoHtmlUrl } from "@githost/github-shapes/repos";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { events as readEvents, type MergedEvent } from "@githost/repo/reads";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import { cursorOf, keyOf, limitOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listRepoEvents: 4,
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
    if (action === "merged")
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
          review: { state: state.toLowerCase(), body: str(p["excerpt"]) },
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
            body: str(p["excerpt"]),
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
          comment: { body: str(p["excerpt"]) },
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

/** GitHub's event: its id, type, actor, repository, payload and time. */
function eventShape(s: EventShaping, e: MergedEvent) {
  const t = typed(s, e);
  if (t === null) return null;
  const actor =
    e.actorId === null ? null : simpleUser(s.origin, s.people(e.actorId));
  return {
    id: String(e.tenantId) + ":" + String(e.seq),
    type: t.type,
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
    payload: t.payload,
    public: true,
    created_at: new Date(e.at).toISOString(),
  };
}

/**
 * `GET /repos/:owner/:repo/events`: a page of the repository's events, newest first, none older
 * than 90 days. `public` is true: whoever reads the list reads the repository. 4 calls.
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
  await deps.repo.get({ repoId: repo.id });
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
    const shaped = eventShape(s, e);
    return shaped === null ? [] : [shaped];
  });
  // Past the window, nothing older is listed: the page ends the list.
  const ended = recent.length < answer.events.length || answer.cursor === null;
  return {
    items,
    next: ended ? null : cursorOf("reads", answer.cursor),
  };
}
