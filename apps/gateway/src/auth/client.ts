// Who a stranger is, for rate limits: the client address Cloudflare saw (CF-Connecting-IP). An IPv6
// client usually holds a whole /64 (one subscriber's prefix), so it counts as one client, as IPv4
// addresses count one by one; an IPv4-mapped IPv6 address is its IPv4 address.

import type { RateLimit } from "@cloudflare/workers-types";

/** The rate-limit key for a client address: an IPv4 address as is, an IPv6 address's /64 prefix. */
export function clientKey(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v.includes(":")) return v;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v)?.[1];
  if (mapped !== undefined) return mapped;
  // Expand "::" to the zero groups it stands for, then keep the first four groups.
  const [head = "", tail] = v.split("::", 2);
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(8 - left.length - right.length).fill("0"),
          ...right,
        ];
  const prefix = groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":");
  return `${prefix}::/64`;
}

/** The header the web UI's server side passes a page view's client address in (UiApi only: the public can't reach it). */
export const CLIENT_IP_HEADER = "x-githost-client-ip";

/**
 * Within the anonymous per-address limit under `key` (the AnonLimiter binding, one call)? The
 * binding is required: an instance without it refuses rather than serving strangers unlimited. A
 * limiter call that fails lets the request through, so a limiter outage doesn't take the host down.
 */
export function withinAnonLimit(
  // Env requires the binding, but a deploy whose config drops it still runs: refuse there.
  env: { AnonLimiter?: RateLimit | undefined },
  key: string,
): Promise<boolean> {
  return within(env.AnonLimiter, key);
}

/**
 * Anonymous git's own per-address limit on its POSTs (the GitLimiter binding, one call), apart
 * from the API's: git clones and fetches come in bursts (a clone is about 3 requests, and CI boxes
 * and NATs share an address), so it's far looser than AnonLimiter, and spending it never spends
 * the API's. The same failure rules as withinAnonLimit.
 */
export function withinGitLimit(
  env: { GitLimiter?: RateLimit | undefined },
  key: string,
): Promise<boolean> {
  return within(env.GitLimiter, key);
}

/**
 * Anonymous git's conversations begun (GET info/refs) per address (the GitStartLimiter binding,
 * one call): tighter than withinGitLimit by the POSTs a conversation makes, so an ordinary client
 * is refused here, where git prints the refusal's words, and not on a POST, where it doesn't.
 */
export function withinGitStartLimit(
  env: { GitStartLimiter?: RateLimit | undefined },
  key: string,
): Promise<boolean> {
  return within(env.GitStartLimiter, key);
}

function within(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (limiter === undefined) return Promise.resolve(false);
  return limiter.limit({ key }).then(
    (r) => r.success,
    () => true,
  );
}
