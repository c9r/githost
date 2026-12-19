// The caller's own Inbox at main's /user paths (the gateway's api/v3-push.ts, api/v3-mutes.ts,
// api/v3-watches.ts and events/notifications.ts putMark; docs/api/push.md):
// - `GET /user/push`: whether this instance pushes, and the key a browser subscribes with (no call);
// - `GET|POST /user/push/devices`, `PATCH|DELETE /user/push/devices/:id`,
//   `POST /user/push/devices/:id/test`: the caller's push devices (@githost/rest/push);
// - `GET /user/mutes`, `DELETE /user/mutes?kind=&target=`: what's muted, and unmuting
//   (@githost/rest/watches);
// - `GET /user/watches`: the caller's watches everywhere (@githost/rest/watches);
// - `GET /user/subscriptions`: the repositories the caller watches (@githost/rest/watches);
// - `PUT /user/marks/*thing {at?}`: move a read marker, answering where it stood.
// Each authenticates the caller, then makes rest's calls (each's BOUNDS): the Inbox, and for a list
// the directory's names. A stranger is 401 before any call.
import { signedIn } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import { iso } from "@githost/github-shapes/time";
import * as Push from "@githost/rest/push";
import * as Watches from "@githost/rest/watches";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** Longest marker name main took. */
const THING_MAX = 300;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** The caller's own Inbox, or 401 for a stranger. */
function inboxOf(deps: Deps): Push.PushAccess {
  return { access: deps.inbox, ref: { accountId: signedIn(deps).accountId } };
}

/** A string field, or undefined when absent; 422 for anything else. */
function textOf(
  body: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

const noContent = (): Response => new Response(null, { status: 204 });

/** @route GET /api/v3/user/push */
async function getPush(call: RestCall): Promise<Response> {
  inboxOf(await depsOf(call, READ_METER));
  return json(Push.pushInfo(call.env.VAPID_PUBLIC_KEY));
}

/** @route GET /api/v3/user/push/devices */
async function getDevices(call: RestCall): Promise<Response> {
  return json(await Push.listDevices(inboxOf(await depsOf(call, READ_METER))));
}

/** @route POST /api/v3/user/push/devices */
async function postDevice(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const a = inboxOf(await depsOf(call, WRITE_METER));
  const device = await Push.addDevice(a, call.env.VAPID_PUBLIC_KEY, {
    subscription: body["subscription"],
    name: textOf(body, "name"),
    renews: textOf(body, "renews"),
    quiet_hours: body["quiet_hours"],
  });
  return json(device, 201);
}

/** @route PATCH /api/v3/user/push/devices/:id */
async function patchDevice(call: RestCall, id: string): Promise<Response> {
  const body = await bodyOf(call.request);
  const a = inboxOf(await depsOf(call, WRITE_METER));
  return json(
    await Push.updateDevice(a, id, {
      name: textOf(body, "name"),
      quiet_hours: body["quiet_hours"],
    }),
  );
}

/** @route DELETE /api/v3/user/push/devices/:id */
async function deleteDevice(call: RestCall, id: string): Promise<Response> {
  await Push.removeDevice(inboxOf(await depsOf(call, WRITE_METER)), id);
  return noContent();
}

/** @route POST /api/v3/user/push/devices/:id/test: 202 when a push went out, else 200. */
async function postDeviceTest(call: RestCall, id: string): Promise<Response> {
  const out = await Push.testDevice(
    inboxOf(await depsOf(call, WRITE_METER)),
    id,
  );
  return json(out, out.result === "sent" ? 202 : 200);
}

/** @route GET /api/v3/user/mutes */
async function getMutes(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  inboxOf(deps);
  const page = await Watches.listMutes(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/user/mutes?kind=&target= */
async function deleteMutes(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  inboxOf(deps);
  await Watches.deleteMute(
    deps,
    call.url.searchParams.get("kind") ?? "",
    call.url.searchParams.get("target") ?? "",
  );
  return noContent();
}

/** @route GET /api/v3/user/watches */
async function getWatches(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  inboxOf(deps);
  const page = await Watches.listWatches(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/subscriptions */
async function getSubscriptions(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  inboxOf(deps);
  const page = await Watches.listUserSubscriptions(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** `at` in a marker's body: ms or an ISO time, never past now; now when absent. */
function markAtOf(
  body: Readonly<Record<string, unknown>>,
  now: number,
): number {
  const v = body["at"];
  if (v === undefined || v === null) return now;
  if (typeof v === "number" && Number.isFinite(v)) return Math.min(v, now);
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return Math.min(t, now);
  }
  throw invalid("at must be a time, in ms or ISO 8601");
}

/**
 * @route PUT /api/v3/user/marks/*thing
 * `{at?}` moves the marker forward, never back, and answers the one before: `{thing, at, previous}`.
 */
async function putMark(call: RestCall, thing: string): Promise<Response> {
  if (thing === "" || thing.length > THING_MAX)
    throw invalid(
      "a marker's thing is 1 to " + String(THING_MAX) + " characters",
    );
  const body =
    call.request.headers.get("content-length") === "0"
      ? {}
      : await bodyOf(call.request);
  const a = inboxOf(await depsOf(call, WRITE_METER));
  const at = markAtOf(body, Date.now());
  const previous = await Push.mark(a, thing, at);
  return json({
    thing,
    at: iso(Math.max(at, previous ?? 0)),
    previous: iso(previous),
  });
}

export {
  deleteDevice,
  deleteMutes,
  getDevices,
  getMutes,
  getPush,
  getSubscriptions,
  getWatches,
  patchDevice,
  postDevice,
  postDeviceTest,
  putMark,
};
