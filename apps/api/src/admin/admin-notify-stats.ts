// How much reached someone (main's docs/api/push.md, the gateway's v3-push.ts):
// - `GET /api/v3/admin/users/:login/notification-stats?hours=` → `{login, hours: [{hour,
//   deliveries: {inbox?, push?, plugin?}, lines: {…}, nil, fold}]}`: the principal's Inbox counts
//   by the hour, and keeps a week; `hours` is 1 to 168 (24 when not given, else 422). Only hours that
//   counted something, oldest first, and in each only the channels that counted.
// A site administrator's (admin-ops.ts siteAdmin: the caller, then auth's word, 403), then the
// account's id from the directory (404 for no one), then its Inbox's `GET /stats` on api's
// `notification-stats` seal for the administrator, the one Inbox route that seal opens. An agent is
// named `owner/name`, as one segment (%2F) or two.
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Inbox (1).
import { HttpError } from "@githost/lib/http-error";
import { STATS_PURPOSE, stats, type StatsHour } from "@githost/repo/inbox";
import { serviceClaim } from "../claims/service-claims.ts";
import { idOf } from "./admin-account-backup.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The hours an answer reaches back by default (main's), and at most (the Inbox keeps a week). */
const DEFAULT_HOURS = 24;
const MAX_HOURS = 168;

/** `?hours=`: a whole number from 1 to MAX_HOURS, else 422 as main answered. */
function hoursOf(url: URL): number {
  const raw = url.searchParams.get("hours");
  const hours = raw === null ? DEFAULT_HOURS : Number(raw);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "hours is a whole number from 1 to " + String(MAX_HOURS),
    });
  return hours;
}

/** Each channel that counted, by name. */
function channels(
  inbox: number,
  push: number,
  plugin: number,
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    Object.entries({ inbox, push, plugin }).filter(([, n]) => n > 0),
  );
}

/** One hour as main answered it: a delivery to the Inbox is one line (one subject). */
function hourOut(h: StatsHour) {
  return {
    hour: new Date(h.hour).toISOString(),
    deliveries: channels(h.delivered, h.pushes, h.takes),
    lines: channels(h.delivered, h.pushed, h.taken),
    nil: h.nil,
    fold: h.fold,
  };
}

/**
 * @route GET /api/v3/admin/users/:login/notification-stats
 */
async function getNotificationStats(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const who = await siteAdmin(call);
  const hours = hoursOf(new URL(call.request.url));
  const accountId = await idOf(call, login);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: STATS_PURPOSE,
      acting: { kind: "for", id: who.caller.principal.id },
      rid: who.req.rid,
    },
    who.req.now,
  );
  const got = await stats(
    { InboxDomain: call.env.InboxDomain, token },
    { accountId },
    hours,
  );
  return Response.json({ login, hours: got.hours.map(hourOut) });
}

export { getNotificationStats };
