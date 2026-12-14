// Push devices (githost's own; docs/api/push.md): the caller's devices that take Web Push, each
// with a name and quiet hours. Every route is one Inbox DO call (the caller's), so authorize + 1;
// "send a test" is that call plus the one push it makes inside the DO.
//
// - GET /user/push: whether this instance pushes, and the key a browser subscribes with.
// - GET /user/push/devices, POST (subscribe), PATCH/DELETE /user/push/devices/:id.
// - POST /user/push/devices/:id/test: one push, now.
// - GET /admin/users/:login/notification-stats?hours=: how much reached a principal, by the hour
//   (events/stats.ts); site administrators only. One Inbox DO call.

import type { Device, Quiet } from "../push/channel";
import { subscriptionOf, vapidOf } from "../push/channel";
import { MAX_DEVICES, NAME_MAX } from "../push/devices";
import { zoneKnown } from "../push/quiet";
import { inboxStub } from "../events/notify";
import { STATS_HOURS, type StatsHour } from "../events/stats";
import { iso } from "./shapes";
import {
  ghBody,
  ghFail,
  ghJson,
  noContent,
  type Route,
  type V3Ctx,
} from "./v3";

const hhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function minutesOf(v: unknown, k: string): number {
  const m =
    typeof v === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  if (m === null) return ghFail(422, `quiet_hours.${k} must be a time, HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** `{start: "22:00", end: "07:00", time_zone: "Europe/Berlin"}`, or null to clear. */
function quietOf(v: unknown): Quiet | null {
  if (v === null) return null;
  if (typeof v !== "object")
    return ghFail(422, "quiet_hours must be an object or null");
  const o = v as Record<string, unknown>;
  const zone = o.time_zone;
  if (typeof zone !== "string" || !zoneKnown(zone))
    return ghFail(422, "quiet_hours.time_zone must be an IANA time zone");
  return {
    start: minutesOf(o.start, "start"),
    end: minutesOf(o.end, "end"),
    zone,
  };
}

function nameOf(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "")
    return ghFail(422, "name must be a non-empty string");
  const s = v.trim();
  if (s.length > NAME_MAX)
    return ghFail(422, `name is at most ${NAME_MAX} characters`);
  return s;
}

const deviceOut = (d: Device) => ({
  id: d.id,
  name: d.name,
  channel: d.address.kind,
  /** The push service, for the reader ("Apple", "Google"): never the endpoint, which is a credential. */
  push_service: new URL(d.address.subscription.endpoint).hostname,
  quiet_hours:
    d.quiet !== undefined
      ? {
          start: hhmm(d.quiet.start),
          end: hhmm(d.quiet.end),
          time_zone: d.quiet.zone,
        }
      : null,
  created_at: iso(d.created_at),
  last_used_at: iso(d.last_used_at),
});

function login(c: V3Ctx): string {
  if (c.subject.type === "Anonymous" || c.subject.id === null)
    return ghFail(422, "the administrator token has no devices of its own");
  return c.subject.login;
}

/** One hour's counters as the API shows them: deliveries and lines by channel, nil and fold. */
function statsHourOut(h: StatsHour) {
  const by = (prefix: string) =>
    Object.fromEntries(
      Object.entries(h.counts)
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, n]) => [k.slice(prefix.length), n]),
    );
  return {
    hour: iso(h.hour),
    deliveries: by("delivery:"),
    lines: by("lines:"),
    nil: h.counts.nil ?? 0,
    fold: h.counts.fold ?? 0,
  };
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/admin/users/:login/notification-stats",
    action: "user",
    handler: async (c) => {
      if (!c.subject.siteAdmin) ghFail(403, "site administrators only");
      const raw = c.url.searchParams.get("hours");
      const hours = raw === null ? 24 : Number(raw);
      if (!Number.isInteger(hours) || hours < 1 || hours > STATS_HOURS)
        ghFail(422, `hours is a whole number from 1 to ${String(STATS_HOURS)}`);
      const login = c.params.login ?? "";
      const hs = await inboxStub(c.env, login).stats(hours);
      return ghJson({ login, hours: hs.map(statsHourOut) });
    },
  },
  {
    method: "GET",
    pattern: "/user/push",
    action: "user",
    handler: async (c) => {
      const v = vapidOf(c.env);
      return ghJson({
        enabled: v !== undefined,
        application_server_key: v?.publicKey ?? null,
        max_devices: MAX_DEVICES,
      });
    },
  },
  {
    method: "GET",
    pattern: "/user/push/devices",
    action: "user",
    handler: async (c) =>
      ghJson((await inboxStub(c.env, login(c)).devices()).map(deviceOut)),
  },
  {
    method: "POST",
    pattern: "/user/push/devices",
    action: "user",
    handler: async (c) => {
      if (vapidOf(c.env) === undefined)
        return ghFail(422, "push notifications aren't set up on this instance");
      const b = await ghBody(c.req);
      const sub = subscriptionOf(c.env, b.subscription);
      if (sub === undefined)
        return ghFail(
          422,
          "subscription must be a browser's PushSubscription (endpoint at a known push service, keys.p256dh, keys.auth)",
        );
      const quiet = b.quiet_hours !== undefined ? quietOf(b.quiet_hours) : null;
      // A renewed subscription (the service worker's pushsubscriptionchange) names the endpoint
      // it replaces, and keeps that device's name and quiet hours.
      const renews = typeof b.renews === "string" ? b.renews : undefined;
      const d = await inboxStub(c.env, login(c)).putDevice(
        { kind: "webpush", subscription: sub },
        b.name !== undefined || renews === undefined
          ? nameOf(b.name)
          : undefined,
        quiet ?? undefined,
        renews,
      );
      if (d === "full")
        return ghFail(
          422,
          `at most ${MAX_DEVICES} devices: remove one in Settings › Notifications first`,
        );
      return ghJson(deviceOut(d), 201);
    },
  },
  {
    method: "PATCH",
    pattern: "/user/push/devices/:id",
    action: "user",
    handler: async (c) => {
      const b = await ghBody(c.req);
      const d = await inboxStub(c.env, login(c)).updateDevice(
        c.params.id ?? "",
        {
          name: b.name !== undefined ? nameOf(b.name) : undefined,
          quiet:
            b.quiet_hours !== undefined ? quietOf(b.quiet_hours) : undefined,
        },
      );
      return d !== undefined ? ghJson(deviceOut(d)) : ghFail(404, "Not Found");
    },
  },
  {
    method: "DELETE",
    pattern: "/user/push/devices/:id",
    action: "user",
    handler: async (c) =>
      (await inboxStub(c.env, login(c)).removeDevice(c.params.id ?? ""))
        ? noContent()
        : ghFail(404, "Not Found"),
  },
  {
    method: "POST",
    pattern: "/user/push/devices/:id/test",
    action: "user",
    handler: async (c) => {
      const out = await inboxStub(c.env, login(c)).testDevice(
        c.params.id ?? "",
      );
      if (out === undefined) return ghFail(404, "Not Found");
      return ghJson({ result: out.kind }, out.kind === "sent" ? 202 : 200);
    },
  },
];
