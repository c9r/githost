// A channel is how one device is reached: a sender behind one interface, per device. Web Push is
// the only one today. A native app's channel (APNs, FCM) joins by adding its address to `Address`
// and its sender to `CHANNELS`: the queue, quiet hours, caps and settings page don't change,
// because they only ever see a Device and a Push.

import type { Env } from "../env";
import {
  endpointAllowed,
  pushRequest,
  topicOf,
  type Subscription,
  type Vapid,
} from "./webpush";
import { unb64url } from "../signin/seal";

/** How a device is reached, by channel. Native channels add their own (`{ kind: "apns"; token }`). */
export type Address = { kind: "webpush"; subscription: Subscription };

/** Local times a device takes no push, in its own time zone; `start` may be after `end` (overnight). */
export interface Quiet {
  /** Minutes after local midnight, 0–1439. */
  start: number;
  end: number;
  /** IANA time zone, as the device reported it (Intl.DateTimeFormat().resolvedOptions().timeZone). */
  zone: string;
}

export interface Device {
  id: string;
  name: string;
  address: Address;
  quiet: Quiet | undefined;
  created_at: number;
  /** When a push last reached it (the push service took it), or a test did. */
  last_used_at: number | undefined;
}

/** What every channel sends: a pointer to one subject, already in words. */
export interface Push {
  /** The subject's key (the slot's); a channel turns it into its collapse key. */
  key: string;
  title: string;
  body: string;
  /** Where the push opens, a path on githost (`/acme/atlas/issues/12`). */
  url: string;
  /** The Inbox thread it points at (0 for a test or a summary). */
  thread: number;
  /** When the change settled. */
  at: number;
}

/** What one send came to. `gone`: the device unsubscribed (404/410); its row is removed. */
export type Outcome =
  | { kind: "sent" }
  | { kind: "gone" }
  | { kind: "retry"; after: number }
  | { kind: "refused"; status: number };

export interface Channel {
  /** Exactly one subrequest: the push service's (or APNs', or FCM's) answer. */
  send(env: Env, address: Address, push: Push, now: number): Promise<Outcome>;
}

/** The browser vendors' push services: a subscription naming anything else is refused (no fetch to arbitrary hosts). */
const PUSH_SERVICES = [
  /^fcm\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

/** May githost post to this endpoint? A vendor's push service over https, or an origin PUSH_ORIGINS names. */
export function pushServiceAllowed(env: Env, endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  const extra = (env.PUSH_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (extra.includes(u.origin)) return endpointAllowed(endpoint, true);
  return (
    endpointAllowed(endpoint, false) &&
    PUSH_SERVICES.some((re) => re.test(u.hostname))
  );
}

/** A subscription as a browser sends it (`PushSubscription.toJSON()`), checked; undefined if it isn't one. */
export function subscriptionOf(env: Env, v: unknown): Subscription | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const endpoint = "endpoint" in v ? v.endpoint : undefined;
  const keys = "keys" in v ? v.keys : undefined;
  if (typeof endpoint !== "string" || endpoint.length > 2048) return undefined;
  if (typeof keys !== "object" || keys === null) return undefined;
  const p256dh = "p256dh" in keys ? keys.p256dh : undefined;
  const auth = "auth" in keys ? keys.auth : undefined;
  if (typeof p256dh !== "string" || typeof auth !== "string") return undefined;
  const strip = (s: string) => s.replace(/=+$/, "");
  if (unb64url(strip(p256dh))?.length !== 65) return undefined;
  if (unb64url(strip(auth))?.length !== 16) return undefined;
  if (!pushServiceAllowed(env, endpoint)) return undefined;
  return { endpoint, p256dh: strip(p256dh), auth: strip(auth) };
}

/** The VAPID config, or undefined when the instance hasn't set it (push off). */
export function vapidOf(
  env: Pick<Env, "VAPID_KEYS" | "VAPID_SUBJECT" | "PUBLIC_ORIGIN">,
): Vapid | undefined {
  if (env.VAPID_KEYS === undefined || env.VAPID_KEYS === "") return undefined;
  const k = JSON.parse(env.VAPID_KEYS) as {
    publicKey?: unknown;
    privateKey?: unknown;
  };
  if (typeof k.publicKey !== "string" || typeof k.privateKey !== "string")
    throw new Error("VAPID_KEYS: expected {publicKey, privateKey}");
  // RFC 8292 §2.1: a mailto: or https: contact, and push services refuse anything else. By
  // default the instance's own origin, when it is https; otherwise a mailto: at its host.
  // An empty PUBLIC_ORIGIN is none, as everywhere else (cloudflare.config.ts declares it "" locally).
  const origin = new URL(
    env.PUBLIC_ORIGIN !== undefined && env.PUBLIC_ORIGIN !== ""
      ? env.PUBLIC_ORIGIN
      : "https://githost.invalid",
  );
  const subject =
    env.VAPID_SUBJECT !== undefined && env.VAPID_SUBJECT !== ""
      ? env.VAPID_SUBJECT
      : origin.protocol === "https:"
        ? `${origin.origin}/`
        : `mailto:githost@${origin.hostname}`;
  return { publicKey: k.publicKey, privateKey: k.privateKey, subject };
}

/** What the service worker receives (apps/web/src/sw/sw.ts reads it): small, versioned. */
export interface WirePush {
  v: 1;
  title: string;
  body: string;
  url: string;
  /** The notification's tag: a newer one for the same subject replaces it in the tray too. */
  tag: string;
  thread: number;
}

/** Seconds a push service keeps a push for a device that's offline: a day, then the Inbox has it. */
export const PUSH_TTL = 86_400;

function retryAfter(res: Response, now: number): number {
  const h = res.headers.get("retry-after");
  const s = h !== null ? Number(h) : NaN;
  if (Number.isFinite(s) && s >= 0) return now + Math.min(s, 3600) * 1000;
  const d = h !== null ? Date.parse(h) : NaN;
  return Number.isFinite(d) ? Math.min(d, now + 3600_000) : now + 60_000;
}

/** Web Push (RFC 8030/8291/8292): one POST to the subscription's push service. */
export const webPush: Channel = {
  async send(env, address, push, now) {
    const vapid = vapidOf(env);
    if (vapid === undefined) return { kind: "refused", status: 0 };
    const sub = address.subscription;
    if (!pushServiceAllowed(env, sub.endpoint))
      return { kind: "refused", status: 0 };
    const tag = await topicOf(push.key);
    const wire: WirePush = {
      v: 1,
      title: push.title,
      body: push.body,
      url: push.url,
      tag,
      thread: push.thread,
    };
    const req = await pushRequest(
      vapid,
      sub,
      new TextEncoder().encode(JSON.stringify(wire)),
      { ttl: PUSH_TTL, urgency: "normal", topic: tag },
      now,
    );
    let res: Response;
    try {
      res = await fetch(req, { redirect: "manual" });
    } catch (e) {
      console.warn(
        `push to ${new URL(sub.endpoint).host} failed: ${String(e)}`,
      );
      return { kind: "retry", after: now + 60_000 };
    }
    await res.body?.cancel();
    if (res.status >= 200 && res.status < 300) return { kind: "sent" };
    if (res.status === 404 || res.status === 410) return { kind: "gone" };
    if (res.status === 429 || res.status >= 500) {
      console.warn(
        `push to ${new URL(sub.endpoint).host}: ${res.status}, retrying`,
      );
      return { kind: "retry", after: retryAfter(res, now) };
    }
    return { kind: "refused", status: res.status };
  },
};

/** Every channel, by address kind. */
export const CHANNELS: Record<Address["kind"], Channel> = { webpush: webPush };
