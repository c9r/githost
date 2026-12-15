// Push devices and read marks over the viewer's Inbox (repo's InboxClient), in the shapes the
// settings and home pages read today (lib/api.ts PushInfo, PushDevice; docs/api/push.md), as the
// gateway's api/v3-push.ts and marks gave them. Each is one Inbox call, but pushInfo, which is
// none. Plain functions with injected deps, @githost/rest's pattern: api serves the same
// /v3/user/push routes, so these can move into rest as they are.

import * as Inbox from "@githost/repo/inbox";
import { ApiError } from "../api-error.ts";

/** Longest device name. */
export const NAME_MAX = 60;

export interface PushDeps {
  /** The viewer's Inbox, and the seal for it. */
  access: Inbox.DomainAccess;
  ref: Inbox.Ref;
  /** The VAPID public key browsers subscribe with; unset when this instance doesn't push. */
  vapidPublicKey: string | undefined;
}

/** Quiet hours as the pages read and write them: local times in the device's own zone. */
export interface QuietHours {
  start: string;
  end: string;
  time_zone: string;
}

export interface PushDevice {
  id: string;
  name: string;
  channel: string;
  push_service: string;
  quiet_hours: QuietHours | null;
  created_at: string;
  last_used_at: string | null;
}

export interface PushInfo {
  enabled: boolean;
  application_server_key: string | null;
  max_devices: number;
}

const hhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function minutesOf(v: string, k: "start" | "end"): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (m === null)
    throw new ApiError(422, `quiet_hours.${k} must be a time, HH:MM`);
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
export function quietOf(q: QuietHours | null): Inbox.Quiet | null {
  if (q === null) return null;
  if (!zoneKnown(q.time_zone))
    throw new ApiError(422, "quiet_hours.time_zone must be an IANA time zone");
  return {
    start: minutesOf(q.start, "start"),
    end: minutesOf(q.end, "end"),
    zone: q.time_zone,
  };
}

function nameOf(v: string): string {
  const s = v.trim();
  if (s === "") throw new ApiError(422, "name must be a non-empty string");
  if (s.length > NAME_MAX)
    throw new ApiError(422, `name is at most ${NAME_MAX} characters`);
  return s;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function deviceOut(d: Inbox.Device): PushDevice {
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
    created_at: iso(d.createdAt),
    last_used_at: d.lastUsedAt !== null ? iso(d.lastUsedAt) : null,
  };
}

const b64url = (b: Uint8Array): string => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/**
 * A device's id: its endpoint's SHA-256, first 16 bytes. So the same endpoint is the same device
 * (subscribing again updates it), and the endpoint, a credential, is never the id or answered back.
 */
export async function deviceIdOf(endpoint: string): Promise<string> {
  const h = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoint),
  );
  return b64url(new Uint8Array(h).subarray(0, 16));
}

const unb64urlLength = (s: string): number | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    return atob(s.replace(/-/g, "+").replace(/_/g, "/")).length;
  } catch {
    return undefined;
  }
};

/**
 * A browser's PushSubscription (`PushSubscription.toJSON()`), checked for shape as the gateway did,
 * or a 422 the page can say. Whether githost may post to the endpoint (a vendor's push service) is
 * the Inbox's to check, since it's the Inbox that posts.
 */
function subscriptionOf(v: unknown): Inbox.Subscription {
  const refuse = (): never => {
    throw new ApiError(
      422,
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
  if (unb64urlLength(strip(p256dh)) !== 65) return refuse();
  if (unb64urlLength(strip(auth)) !== 16) return refuse();
  return { endpoint, keys: { p256dh: strip(p256dh), auth: strip(auth) } };
}

/** repo's HttpError as the pages read errors. */
async function inbox<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof Error && "status" in e && typeof e.status === "number")
      throw new ApiError(e.status, e.message);
    throw e;
  }
}

export function pushReads(d: PushDeps) {
  return {
    /** Whether this instance pushes, and the key a browser subscribes with. No call. */
    pushInfo: (): Promise<PushInfo> =>
      Promise.resolve({
        enabled: d.vapidPublicKey !== undefined && d.vapidPublicKey !== "",
        application_server_key:
          d.vapidPublicKey !== undefined && d.vapidPublicKey !== ""
            ? d.vapidPublicKey
            : null,
        max_devices: Inbox.MAX_DEVICES,
      }),

    pushDevices: async (): Promise<PushDevice[]> =>
      (await inbox(() => Inbox.devices(d.access, d.ref))).devices.map(
        deviceOut,
      ),

    /** Subscribe this browser, or update it: the same endpoint is the same device. */
    addPushDevice: async (b: {
      subscription: unknown;
      /** Absent when `renews` names the device whose name it keeps. */
      name?: string;
      /** The endpoint a renewed subscription replaces (the service worker's pushsubscriptionchange). */
      renews?: string;
      quiet_hours?: QuietHours | null;
    }): Promise<PushDevice> => {
      if (d.vapidPublicKey === undefined || d.vapidPublicKey === "")
        throw new ApiError(
          422,
          "push notifications aren't set up on this instance",
        );
      const subscription = subscriptionOf(b.subscription);
      const quiet = b.quiet_hours !== undefined ? quietOf(b.quiet_hours) : null;
      const renews = b.renews !== undefined ? await deviceIdOf(b.renews) : null;
      const name =
        b.name !== undefined || renews === null ? nameOf(b.name ?? "") : null;
      return deviceOut(
        await inbox(async () =>
          Inbox.putDevice(
            d.access,
            d.ref,
            await deviceIdOf(subscription.endpoint),
            { subscription, name, quiet, renews },
          ),
        ),
      );
    },

    updatePushDevice: async (
      id: string,
      b: { name?: string; quiet_hours?: QuietHours | null },
    ): Promise<PushDevice> =>
      deviceOut(
        await inbox(() =>
          Inbox.patchDevice(d.access, d.ref, id, {
            ...(b.name !== undefined ? { name: nameOf(b.name) } : {}),
            ...(b.quiet_hours !== undefined
              ? { quiet: quietOf(b.quiet_hours) }
              : {}),
          }),
        ),
      ),

    removePushDevice: (id: string): Promise<void> =>
      inbox(() => Inbox.deleteDevice(d.access, d.ref, id)),

    testPushDevice: (
      id: string,
    ): Promise<{ result: "sent" | "gone" | "retry" | "refused" }> =>
      inbox(() => Inbox.testDevice(d.access, d.ref, id)),

    /**
     * A read marker: moves the viewer's marker for `thing` to `at` (never back; 0 only reads) and
     * answers where it stood before, as an ISO time, or null if never set.
     */
    mark: async (thing: string, at: number): Promise<string | null> => {
      const { previous } = await inbox(() =>
        Inbox.mark(d.access, d.ref, thing, { at }),
      );
      return previous !== null ? iso(previous) : null;
    },
  };
}

export type PushReads = ReturnType<typeof pushReads>;
