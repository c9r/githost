// `/api/v3/notifications`: GitHub's notifications API over the caller's Inbox DO (one call per
// request), plus our `GET /notifications/count` → `{unread}` for the UI shell (account notices
// included), and `GET /user/notices`, the account notices GitHub's list leaves out.

import {
  conditional,
  ghFail,
  ghJson,
  routeRepo,
  type Route,
  type V3Ctx,
} from "../api/v3";
import { linkNext, pageOf, perPage } from "./paging";
import { repositoryObject } from "../hooks/store";
import type { Thread } from "./inbox";
import { tokenScope } from "../auth/can";
import type { Scope } from "./slots";
import { inboxStub } from "./notify";
import { bodyOf } from "../push/copy";
import { isJsonObject, type Json, type JsonObject } from "../json";

/** A time as GitHub writes it: ISO 8601, or null where there's none. */
const iso = (ms: number | undefined) =>
  ms === undefined ? null : new Date(ms).toISOString();

function threadOut(c: V3Ctx, t: Thread) {
  const url = `${c.origin}/api/v3/notifications/threads/${t.id}`;
  let repository = null;
  if (t.repo !== undefined) {
    const [first, second] = t.repo.full_name.split("/", 2);
    const [owner, name] =
      first !== undefined && second !== undefined
        ? [first, second]
        : ["acceptance", t.repo.full_name];
    repository = repositoryObject(
      t.repo.id,
      owner,
      name,
      t.repo.visibility,
      c.origin,
      t.repo.owner_type,
    );
  }
  return {
    id: String(t.id),
    /** null only on githost's account notices (GET /user/notices), never in GitHub's list. */
    repository,
    subject: {
      title: t.subject.title,
      url: t.subject.url.startsWith("/")
        ? `${c.origin}${t.subject.url}`
        : t.subject.url,
      latest_comment_url: null,
      type: t.subject.type,
    },
    reason: t.reason,
    unread: t.unread,
    updated_at: iso(t.updated_at),
    last_read_at: iso(t.last_read_at),
    url,
    subscription_url: `${url}/subscription`,
    /** githost's addition: who caused the latest update. */
    actor: t.actor ?? null,
    /**
     * githost's addition: what changed since you last saw it, in the words a push uses
     * ("Assigned to you · 3 new comments from scout"); null once read.
     */
    summary:
      t.change !== undefined
        ? bodyOf(
            { reason: t.reason, actor: t.actor, change: t.change },
            t.actor?.login,
          )
        : null,
    /** githost's addition: a message's whole text (subject type Message); its sender is `actor`. */
    ...(t.text !== undefined ? { message: { text: t.text } } : {}),
    /** githost's addition: a watch's thread names the watch and what it covers since it rang. */
    ...(t.watch !== undefined ? { watch: t.watch } : {}),
    /** githost's addition (V2-3): the retired agent a mention named; it reached you as its nearest active ancestor. */
    ...(t.retired_mention !== undefined
      ? { retired_mention: { login: t.retired_mention } }
      : {}),
  };
}

const bool = (v: string | null) => v === "true" || v === "1";

function time(v: string | null, field: string): number | undefined {
  if (v === null) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? ghFail(422, `${field} must be an ISO 8601 time`) : t;
}

/** githost's own: the caller's account notices (a plan's warnings, billing), newest first, unread unless `all`. */
async function notices(c: V3Ctx): Promise<Response> {
  const q = c.url.searchParams;
  const n = perPage(c.url, 50);
  const page = pageOf(c.url);
  const { threads } = (await inboxStub(c.env, c.subject.login).listPage({
    all: bool(q.get("all")),
    participating: false,
    since: undefined,
    before: undefined,
    repo: undefined,
    perPage: n,
    page,
    notices: true,
  })) as { threads: Thread[] };
  return ghJson(
    threads.map((t) => threadOut(c, t)),
    200,
    threads.length === n ? linkNext(c.url, "page", String(page + 1)) : {},
  );
}

async function list(c: V3Ctx, repo: string | undefined): Promise<Response> {
  const q = c.url.searchParams;
  const n = perPage(c.url, 50);
  const page = pageOf(c.url);
  const { threads, changedAt } = await inboxStub(
    c.env,
    c.subject.login,
  ).listPage({
    all: bool(q.get("all")),
    participating: bool(q.get("participating")),
    since: time(q.get("since"), "since"),
    before: time(q.get("before"), "before"),
    repo,
    perPage: n,
    page,
    // githost's addition: one reason's threads (`reason=watch`: what an agent's watches rang).
    reason: q.get("reason") ?? undefined,
    scope: scopeOf(c),
  });
  // Every change to the inbox moves changedAt: it is the version (GitHub's Last-Modified,
  // If-Modified-Since and X-Poll-Interval; docs/api/v3.md, "Conditional requests").
  const cond = await conditional(c, changedAt ?? "none", changedAt ?? null, {
    "x-poll-interval": "60",
  });
  if (cond.notModified !== null) return cond.notModified;
  const res = ghJson(
    threads.map((t) => threadOut(c, t)),
    200,
    threads.length === n ? linkNext(c.url, "page", String(page + 1)) : {},
  );
  for (const [k, v] of Object.entries(cond.headers)) res.headers.set(k, v);
  return res;
}

/**
 * The repositories the caller may see of its own inbox: a fine-grained token narrowed to some
 * repositories sees, counts, takes, reads and marks only their threads; anything else (a session,
 * a full-access token, a token for "all") the whole inbox. A slot elsewhere stays pending for the
 * owner's other credentials. Passed in the one Inbox call: no subrequest.
 */
function scopeOf(c: V3Ctx): Scope {
  return tokenScope(c.subject.token);
}

async function markAll(c: V3Ctx, repo: string | undefined): Promise<Response> {
  // No body, bad JSON or anything but an object reads as `{}`: now.
  let v: JsonObject = {};
  if (c.req.headers.get("content-length") !== "0") {
    try {
      const raw = await c.req.json<Json>();
      if (isJsonObject(raw)) v = raw;
    } catch {
      v = {};
    }
  }
  const at =
    typeof v.last_read_at === "string"
      ? time(v.last_read_at, "last_read_at")!
      : Date.now();
  await inboxStub(c.env, c.subject.login).markAllRead(at, repo, scopeOf(c));
  return ghJson({ message: "Notifications marked as read." }, 202);
}

/**
 * `GET /notifications?wait=<s>` (ours): what settled for the caller since its last acknowledged
 * delivery, as one delivery leased for two minutes, or `{"delivery": null}` after waiting up to
 * `wait` seconds (≤ 50) for something to settle. One Inbox call, which holds the wait itself.
 */
async function take(c: V3Ctx): Promise<Response> {
  const w = Number(c.url.searchParams.get("wait"));
  if (!Number.isFinite(w) || w < 0)
    return ghFail(422, "wait must be a number of seconds, 0 to 50");
  const { delivery } = await inboxStub(c.env, c.subject.login).take(
    c.subject.login,
    w,
    scopeOf(c),
  );
  return ghJson({
    delivery:
      delivery === null
        ? null
        : {
            ...delivery,
            lines: delivery.lines.map((l) => ({
              ...l,
              subject: {
                ...l.subject,
                url: l.subject.url.startsWith("/")
                  ? `${c.origin}${l.subject.url}`
                  : l.subject.url,
              },
            })),
          },
  });
}

const deliveryId = (v: string | undefined): string =>
  v !== undefined && /^[0-9a-f]{16}$/.test(v) ? v : ghFail(404, "Not Found");

/**
 * `POST /notifications/read` (ours): the caller opened the subject (MCP issue, pull_request), so
 * its pending notification closes and its thread is read. The body names it:
 * `{"repo": "owner/name", "type": "Issue" | "PullRequest", "number"}`, or an issue file's
 * `{"repo", "type": "File", "path"}`. → 204. One Inbox call; nothing is said of the subject itself.
 */
async function readSubject(c: V3Ctx): Promise<Response> {
  const raw = await c.req.json<Json>().catch(() => undefined);
  const b: JsonObject = isJsonObject(raw) ? raw : {};
  const { repo, type, number, path } = b;
  const at =
    type === "File"
      ? typeof path === "string" && path !== ""
        ? path
        : undefined
      : (type === "Issue" || type === "PullRequest") &&
          typeof number === "number" &&
          Number.isInteger(number) &&
          number >= 1
        ? String(number)
        : undefined;
  if (
    typeof repo !== "string" ||
    !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
    typeof type !== "string" ||
    at === undefined
  )
    return ghFail(
      422,
      'body must be {"repo": "owner/name", "type": "Issue" | "PullRequest", "number"} or {"repo", "type": "File", "path"}',
    );
  // Outside a narrowed token's repositories: as for no such subject.
  if (
    !(await inboxStub(c.env, c.subject.login).readSubject(
      `${repo}|${type}|${at}`,
      scopeOf(c),
    ))
  )
    return ghFail(404, "Not Found");
  return new Response(null, { status: 204 });
}

const threadId = (c: V3Ctx) => {
  const n = Number(c.params.thread_id);
  return Number.isInteger(n) && n > 0 ? n : ghFail(404, "Not Found");
};

/** A repository's notifications are someone's own: a stranger is asked to sign in, as on GitHub. */
function signedIn(c: V3Ctx): void {
  if (c.subject.type === "Anonymous" || c.subject.id === null)
    ghFail(401, "Requires authentication");
}

/**
 * githost's own: a read marker, one per person per thing that isn't a thread (the Record home of
 * a project: `record:<repo id>/<project>`). PUT `{at?}` (ms or ISO; default now) moves it
 * forward, never back, and answers the one before, so a page can show what's new since then.
 */
async function putMark(c: V3Ctx): Promise<Response> {
  const thing = c.params.thing ?? "";
  if (thing === "" || thing.length > 300)
    ghFail(422, "a marker's thing is 1 to 300 characters");
  let v: Record<string, unknown> = {};
  if (c.req.headers.get("content-length") !== "0") {
    try {
      v = (await c.req.json<Record<string, unknown> | null>()) ?? {};
    } catch {
      v = {};
    }
  }
  const at =
    typeof v.at === "number" && Number.isFinite(v.at)
      ? Math.min(v.at, Date.now())
      : typeof v.at === "string"
        ? Math.min(time(v.at, "at")!, Date.now())
        : Date.now();
  const before = await inboxStub(c.env, c.subject.login).mark(thing, at);
  return ghJson({
    thing,
    at: iso(Math.max(at, before ?? 0)),
    previous: iso(before),
  });
}

export const routes: Route[] = [
  {
    method: "PUT",
    pattern: "/user/marks/*thing",
    action: "user",
    handler: putMark,
  },
  {
    method: "GET",
    pattern: "/notifications",
    action: "user",
    // `?wait=<s>` (ours): the agents' channel, one leased delivery (events/slots.ts).
    handler: (c) =>
      c.url.searchParams.has("wait") ? take(c) : list(c, undefined),
  },
  {
    method: "POST",
    pattern: "/notifications/deliveries/:delivery_id/ack",
    action: "user",
    // Only the caller's own read state: a fine-grained token may (auth/can.ts FineGrainedOptIn).
    fineGrained: "own-inbox",
    handler: async (c) =>
      ghJson(
        await inboxStub(c.env, c.subject.login).ack(
          deliveryId(c.params.delivery_id),
          scopeOf(c),
        ),
      ),
  },
  {
    method: "POST",
    pattern: "/notifications/read",
    action: "user",
    // Only the caller's own read state: a fine-grained token may (auth/can.ts FineGrainedOptIn).
    fineGrained: "own-inbox",
    handler: readSubject,
  },
  {
    method: "PUT",
    pattern: "/notifications",
    action: "user",
    // Only the caller's own read state: a fine-grained token may (auth/can.ts FineGrainedOptIn).
    fineGrained: "own-inbox",
    handler: (c) => markAll(c, undefined),
  },
  { method: "GET", pattern: "/user/notices", action: "user", handler: notices },
  {
    method: "GET",
    pattern: "/notifications/count",
    action: "user",
    handler: async (c) =>
      ghJson(await inboxStub(c.env, c.subject.login).count(scopeOf(c))),
  },
  {
    method: "GET",
    pattern: "/notifications/threads/:thread_id",
    action: "user",
    handler: async (c) => {
      const t = await inboxStub(c.env, c.subject.login).get(
        threadId(c),
        scopeOf(c),
      );
      return t !== undefined
        ? ghJson(threadOut(c, t))
        : ghFail(404, "Not Found");
    },
  },
  {
    method: "PATCH",
    pattern: "/notifications/threads/:thread_id",
    action: "user",
    // Only the caller's own read state: a fine-grained token may (auth/can.ts FineGrainedOptIn).
    fineGrained: "own-inbox",
    handler: async (c) => {
      if (
        !(await inboxStub(c.env, c.subject.login).markRead(
          threadId(c),
          scopeOf(c),
        ))
      )
        ghFail(404, "Not Found");
      return new Response(null, { status: 205 });
    },
  },
  {
    method: "DELETE",
    pattern: "/notifications/threads/:thread_id",
    action: "user",
    // Only the caller's own read state: a fine-grained token may (auth/can.ts FineGrainedOptIn).
    fineGrained: "own-inbox",
    handler: async (c) => {
      const scope = scopeOf(c);
      // A narrowed token: a thread outside its repositories is as no thread (404, not 403).
      if (
        !(await inboxStub(c.env, c.subject.login).done(threadId(c), scope)) &&
        scope !== undefined
      )
        ghFail(404, "Not Found");
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/notifications",
    action: "metadata:read",
    handler: (c) => {
      signedIn(c);
      return list(c, routeRepo(c).full);
    },
  },
  {
    method: "PUT",
    pattern: "/repos/:owner/:repo/notifications",
    action: "metadata:read",
    handler: (c) => {
      signedIn(c);
      return markAll(c, routeRepo(c).full);
    },
  },
];
