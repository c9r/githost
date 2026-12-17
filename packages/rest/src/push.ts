// Push devices and read marks over the caller's own Inbox (docs/api/push.md), in the shapes main's
// gateway answered (api/v3-push.ts, events/notifications.ts putMark), for api's /v3/user/push and
// /v3/user/marks routes and the web's settings and home pages alike. Each is one Inbox call, but
// pushInfo, which is none: the VAPID public key is the front's own setting. A device's id is its
// endpoint's digest, so subscribing again is the same device and the endpoint, a credential, is
// never an id or answered back. The Inbox decides what it keeps: a known push service, at most
// MAX_DEVICES, a marker's name.

import { b64url, unb64url } from "@githost/lib/bytes";
import { HttpError } from "@githost/lib/http-error";
import * as Inbox from "@githost/repo/inbox";

/** The caller's own Inbox, and the seal for it. */
export interface PushAccess {
  readonly access: Inbox.DomainAccess;
  readonly ref: Inbox.Ref;
}

/** Longest device name. */
export const NAME_MAX = 60;

/** Each function's subrequests at most. */
export const BOUNDS = {
  pushInfo: 0,
  listDevices: 1,
  addDevice: 1,
  updateDevice: 1,
  removeDevice: 1,
  testDevice: 1,
  mark: 1,
} as const;

/** Quiet hours as clients read and write them: local times in the device's own zone. */
export interface QuietHours {
  readonly start: string;
  readonly end: string;
  readonly time_zone: string;
}

export interface PushDevice {
  readonly id: string;
  readonly name: string;
  readonly channel: string;
  readonly push_service: string;
  readonly quiet_hours: QuietHours | null;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

export interface PushInfo {
  readonly enabled: boolean;
  readonly application_server_key: string | null;
  readonly max_devices: number;
}

/** `POST /user/push/devices`'s body. */
export interface DeviceBody {
  readonly subscription: unknown;
  /** Absent when `renews` names the device whose name it keeps. */
  readonly name?: string | undefined;
  /** The endpoint a renewed subscription replaces (the service worker's pushsubscriptionchange). */
  readonly renews?: string | undefined;
  /** QuietHours, or null to clear; checked here (quietOf). */
  readonly quiet_hours?: unknown;
}

/** `PATCH /user/push/devices/:id`'s body. */
export interface DevicePatchBody {
  readonly name?: string | undefined;
  /** QuietHours, or null to clear; checked here (quietOf). */
  readonly quiet_hours?: unknown;
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

const hhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** A time as GitHub writes one, without milliseconds (github-shapes' iso, never null here). */
const isoAt = (ms: number): string =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function minutesOf(v: unknown, k: "start" | "end"): number {
  const m =
    typeof v === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  if (m === null) throw invalid(`quiet_hours.${k} must be a time, HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function zoneKnown(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** `{start: "22:00", end: "07:00", time_zone: "Europe/Berlin"}` as the Inbox keeps it, or null to clear. */
export function quietOf(q: unknown): Inbox.Quiet | null {
  if (q === null) return null;
  if (typeof q !== "object")
    throw invalid("quiet_hours must be an object or null");
  const zone = "time_zone" in q ? q.time_zone : undefined;
  if (typeof zone !== "string" || !zoneKnown(zone))
    throw invalid("quiet_hours.time_zone must be an IANA time zone");
  return {
    start: minutesOf("start" in q ? q.start : undefined, "start"),
    end: minutesOf("end" in q ? q.end : undefined, "end"),
    zone,
  };
}

function nameOf(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s === "") throw invalid("name must be a non-empty string");
  if (s.length > NAME_MAX)
    throw invalid(`name is at most ${String(NAME_MAX)} characters`);
  return s;
}

export function deviceShape(d: Inbox.Device): PushDevice {
  return {
    id: d.deviceId,
    name: d.name,
    channel: d.channel,
    push_service: d.pushService,
    quiet_hours:
      d.quiet !== null
        ? {
            start: hhmm(d.quiet.start),
            end: hhmm(d.quiet.end),
            time_zone: d.quiet.zone,
          }
        : null,
    created_at: isoAt(d.createdAt),
    last_used_at: d.lastUsedAt !== null ? isoAt(d.lastUsedAt) : null,
  };
}

/** A device's id: its endpoint's SHA-256, first 16 bytes. */
export async function deviceIdOf(endpoint: string): Promise<string> {
  const h = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoint),
  );
  return b64url(new Uint8Array(h).subarray(0, 16));
}

/**
 * A browser's PushSubscription (`PushSubscription.toJSON()`), checked for shape as the gateway did.
 * Whether githost may post to the endpoint (a vendor's push service) is the Inbox's to check.
 */
function subscriptionOf(v: unknown): Inbox.Subscription {
  const refuse = (): never => {
    throw invalid(
      "subscription must be a browser's PushSubscription (endpoint at a known push service, keys.p256dh, keys.auth)",
    );
  };
  if (typeof v !== "object" || v === null) return refuse();
  const endpoint = "endpoint" in v ? v.endpoint : undefined;
  const keys = "keys" in v ? v.keys : undefined;
  if (typeof endpoint !== "string" || endpoint.length > 2048) return refuse();
  if (typeof keys !== "object" || keys === null) return refuse();
  const p256dh = "p256dh" in keys ? keys.p256dh : undefined;
  const auth = "auth" in keys ? keys.auth : undefined;
  if (typeof p256dh !== "string" || typeof auth !== "string") return refuse();
  const strip = (s: string) => s.replace(/=+$/, "");
  if (unb64url(strip(p256dh))?.length !== 65) return refuse();
  if (unb64url(strip(auth))?.length !== 16) return refuse();
  return { endpoint, keys: { p256dh: strip(p256dh), auth: strip(auth) } };
}

/** Whether this instance pushes, and the key a browser subscribes with. No call. */
export function pushInfo(vapidPublicKey: string | undefined): PushInfo {
  const key =
    vapidPublicKey !== undefined && vapidPublicKey !== ""
      ? vapidPublicKey
      : null;
  return {
    enabled: key !== null,
    application_server_key: key,
    max_devices: Inbox.MAX_DEVICES,
  };
}

/** `GET /user/push/devices`: the caller's devices. 1 call. */
export async function listDevices(a: PushAccess): Promise<PushDevice[]> {
  return (await Inbox.devices(a.access, a.ref)).devices.map(deviceShape);
}

/**
 * `POST /user/push/devices`: subscribe this browser, or update it (the same endpoint is the same
 * device). 422 when this instance doesn't push. 1 call.
 */
export async function addDevice(
  a: PushAccess,
  vapidPublicKey: string | undefined,
  b: DeviceBody,
): Promise<PushDevice> {
  if (!pushInfo(vapidPublicKey).enabled)
    throw invalid("push notifications aren't set up on this instance");
  const subscription = subscriptionOf(b.subscription);
  const quiet = b.quiet_hours !== undefined ? quietOf(b.quiet_hours) : null;
  const renews = b.renews !== undefined ? await deviceIdOf(b.renews) : null;
  const name =
    b.name !== undefined || renews === null ? nameOf(b.name ?? "") : null;
  return deviceShape(
    await Inbox.putDevice(
      a.access,
      a.ref,
      await deviceIdOf(subscription.endpoint),
      { subscription, name, quiet, renews },
    ),
  );
}

/** `PATCH /user/push/devices/:id`: rename, or set or clear quiet hours. 1 call. */
export async function updateDevice(
  a: PushAccess,
  id: string,
  b: DevicePatchBody,
): Promise<PushDevice> {
  return deviceShape(
    await Inbox.patchDevice(a.access, a.ref, id, {
      ...(b.name !== undefined ? { name: nameOf(b.name) } : {}),
      ...(b.quiet_hours !== undefined ? { quiet: quietOf(b.quiet_hours) } : {}),
    }),
  );
}

/** `DELETE /user/push/devices/:id`. 1 call. */
export async function removeDevice(a: PushAccess, id: string): Promise<void> {
  await Inbox.deleteDevice(a.access, a.ref, id);
}

/** `POST /user/push/devices/:id/test`: one push, now, and what the push service answered. 1 call. */
export async function testDevice(
  a: PushAccess,
  id: string,
): Promise<{ readonly result: "sent" | "gone" | "retry" | "refused" }> {
  return await Inbox.testDevice(a.access, a.ref, id);
}

/**
 * A read marker: moves the caller's marker for `thing` to `at` (never back; 0 only reads) and
 * answers where it stood before, in ms, or null if never set. 1 call.
 */
export async function mark(
  a: PushAccess,
  thing: string,
  at: number,
): Promise<number | null> {
  return (await Inbox.mark(a.access, a.ref, thing, { at })).previous;
}
