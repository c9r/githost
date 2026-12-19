// REST v3's notifications (docs/api/v3.md, main's events/notifications.ts): GitHub's
// `/notifications`, a thread, its subscription and `/repos/:owner/:repo/notifications`, each the
// caller's own Inbox through @githost/rest; and main's own beside them: `/notifications/count` for
// a shell's dot, `?wait=` for the agents' channel, a delivery's ack, and `POST /notifications/read`
// for a subject the caller opened. An anonymous caller has no Inbox: 401, before any call.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { signInRefusal } from "@githost/rest/names";
import * as Notifications from "@githost/rest/notifications";
import * as Ready from "@githost/rest/ready";
import { serviceClaim } from "../claims/service-claims.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** A GitHub time (ISO 8601) in ms; 422 for one that isn't. */
function timeOf(raw: string, key: string): number {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw invalid(key + " must be an ISO 8601 time");
  return ms;
}

/** `?all=&participating=&reason=&since=&before=&per_page=&cursor=`, as GitHub's list takes them. */
function queryOf(url: URL): Notifications.NotificationsQuery {
  const p = url.searchParams;
  const since = p.get("since");
  const before = p.get("before");
  return {
    ...pageQueryOf(url),
    all: p.get("all") === "true",
    participating: p.get("participating") === "true",
    reason: p.get("reason") ?? undefined,
    since: since === null ? undefined : timeOf(since, "since"),
    before: before === null ? undefined : timeOf(before, "before"),
  };
}

/** `{last_read_at?}`: up to then, now when absent. */
function readBodyOf(
  body: Readonly<Record<string, unknown>>,
): Notifications.MarkReadBody {
  const at = body["last_read_at"];
  if (at === undefined || at === null) return {};
  if (typeof at !== "string")
    throw invalid("last_read_at must be an ISO 8601 time");
  return { lastReadAt: timeOf(at, "last_read_at") };
}

/** A thread id from the path; a non-number is the Inbox's 404 too. */
const threadOf = (id: string): number =>
  /^\d{1,15}$/.test(id) ? Number(id) : 0;

/**
 * @route GET /api/v3/notifications
 * GitHub's list; with `?wait=` (main's agents' channel) what's ready within it, leased.
 */
async function getNotifications(call: RestCall): Promise<Response> {
  const wait = call.url.searchParams.get("wait");
  if (wait !== null) {
    const w = Number(wait);
    if (!Number.isFinite(w) || w < 0 || w > Notifications.WAIT_MAX_S)
      throw invalid(
        "wait must be a number of seconds, 0 to " +
          String(Notifications.WAIT_MAX_S),
      );
    return json(
      await Notifications.takeDelivery(
        await depsOf(call, READ_METER),
        w,
        call.url.searchParams.get("turn") === "true",
      ),
    );
  }
  const q = queryOf(call.url);
  const deps = await depsOf(call, READ_METER);
  return pageResponse(
    deps.origin,
    call.url,
    await Notifications.listNotifications(deps, q),
  );
}

/** @route GET /api/v3/user/notices */
async function getNotices(call: RestCall): Promise<Response> {
  const q = queryOf(call.url);
  const deps = await depsOf(call, READ_METER);
  return pageResponse(
    deps.origin,
    call.url,
    await Notifications.listNotices(deps, q),
  );
}

/** @route GET /api/v3/user/ready */
async function getReady(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const seal = deps.auth.token;
  if (seal === undefined) throw signInRefusal(deps);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "reach",
      acting: { kind: "on", seal },
      rid: call.request.headers.get("cf-ray") ?? crypto.randomUUID(),
    },
    Date.now(),
  );
  const access = { TenantDomain: call.env.TenantDomain, token };
  return json(
    await Ready.readyForYou(deps, (tenantId, body) =>
      TenantClient.roles(access, { tenantId }, body),
    ),
  );
}

/** @route PUT /api/v3/notifications */
async function putNotifications(call: RestCall): Promise<Response> {
  const body = readBodyOf(await bodyOf(call.request));
  await Notifications.markAllRead(await depsOf(call, WRITE_METER), body);
  return json({ message: "Notifications marked as read." }, 202);
}

/** @route GET /api/v3/notifications/count */
async function getCount(call: RestCall): Promise<Response> {
  return json(
    await Notifications.countNotifications(await depsOf(call, READ_METER)),
  );
}

/** @route GET /api/v3/notifications/threads/:thread_id */
async function getThread(call: RestCall, id: string): Promise<Response> {
  return json(
    await Notifications.getThread(await depsOf(call, READ_METER), threadOf(id)),
  );
}

/** @route PATCH /api/v3/notifications/threads/:thread_id */
async function patchThread(call: RestCall, id: string): Promise<Response> {
  await Notifications.markThreadRead(
    await depsOf(call, WRITE_METER),
    threadOf(id),
  );
  return new Response(null, { status: 205 });
}

/** @route DELETE /api/v3/notifications/threads/:thread_id */
async function deleteThread(call: RestCall, id: string): Promise<Response> {
  await Notifications.markThreadDone(
    await depsOf(call, WRITE_METER),
    threadOf(id),
  );
  return new Response(null, { status: 204 });
}

/** @route PUT /api/v3/notifications/threads/:thread_id/subscription */
async function putThreadSubscription(
  call: RestCall,
  id: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const ignored = body["ignored"] ?? false;
  if (typeof ignored !== "boolean") throw invalid("ignored must be a boolean");
  return json(
    await Notifications.setThreadSubscription(
      await depsOf(call, WRITE_METER),
      threadOf(id),
      ignored,
    ),
  );
}

/** @route DELETE /api/v3/notifications/threads/:thread_id/subscription */
async function deleteThreadSubscription(
  call: RestCall,
  id: string,
): Promise<Response> {
  await Notifications.deleteThreadSubscription(
    await depsOf(call, WRITE_METER),
    threadOf(id),
  );
  return new Response(null, { status: 204 });
}

/** @route POST /api/v3/notifications/deliveries/:delivery_id/ack */
async function postAck(call: RestCall, id: string): Promise<Response> {
  await Notifications.ackDelivery(await depsOf(call, WRITE_METER), id);
  return json({ acked: true });
}

/**
 * @route POST /api/v3/notifications/read
 * `{repo: "owner/name", type: "Issue" | "PullRequest", number}` or `{repo, type: "File", path}`.
 */
async function postRead(call: RestCall): Promise<Response> {
  const b = await bodyOf(call.request);
  const { repo, type, number, path } = b;
  const numbered =
    (type === "Issue" || type === "PullRequest") &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number >= 1;
  const filed = type === "File" && typeof path === "string" && path !== "";
  if (
    typeof repo !== "string" ||
    !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
    !(numbered || filed)
  )
    throw invalid(
      'body must be {"repo": "owner/name", "type": "Issue" | "PullRequest", "number"} or {"repo", "type": "File", "path"}',
    );
  await Notifications.readSubject(await depsOf(call, WRITE_METER), {
    repo,
    type:
      type === "Issue"
        ? "Issue"
        : type === "PullRequest"
          ? "PullRequest"
          : "File",
    number: numbered ? number : null,
    path: filed ? path : null,
  });
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/notifications */
async function getRepoNotifications(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = queryOf(call.url);
  const deps = await depsOf(call, READ_METER);
  return pageResponse(
    deps.origin,
    call.url,
    await Notifications.repoNotifications(deps, owner, name, q),
  );
}

/** @route PUT /api/v3/repos/:owner/:repo/notifications */
async function putRepoNotifications(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = readBodyOf(await bodyOf(call.request));
  await Notifications.markRepoRead(
    await depsOf(call, WRITE_METER),
    owner,
    name,
    body,
  );
  return json({ message: "Notifications marked as read." }, 202);
}

export {
  deleteThread,
  deleteThreadSubscription,
  getCount,
  getReady,
  getNotices,
  getNotifications,
  getRepoNotifications,
  getThread,
  patchThread,
  postAck,
  postRead,
  putNotifications,
  putRepoNotifications,
  putThreadSubscription,
};
