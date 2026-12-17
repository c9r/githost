// The reader's time zone, per request (design-head, 2026-12-17: every moment a person reads is in
// their own zone, never UTC). every page's script (components/LocalTimes.astro) sets the `tz` cookie from the browser's own zone on the
// first page anyone loads; before it exists, Cloudflare's guess from the address stands in. The
// middleware runs each request inside `run`, and lib/format.ts reads the zone back through
// setZoneSource: the zone lives in the request's async context, never in a module's state, which
// an isolate shares between requests.
//
// A render that may be kept and served to someone else (a stranger's cached page) runs with no
// zone: its moments read relative, and the browser writes the rest in its own zone.
import { AsyncLocalStorage } from "node:async_hooks";
import { setZoneSource } from "./format.ts";

/** The cookie every page's script writes (lib/local-times.ts rememberZone): the browser's IANA zone, URI-encoded. */
export const ZONE_COOKIE = "tz";

/** The request's zone, where it's known; mutable so the middleware can drop it once it learns the render is kept. */
interface ZoneSlot {
  zone: string | undefined;
}

const store = new AsyncLocalStorage<ZoneSlot>();
setZoneSource(() => store.getStore()?.zone);

/** `fn`, with `zone` as the zone lib/format.ts writes moments in, for everything it awaits. */
export function runInZone<T>(slot: ZoneSlot, fn: () => T): T {
  return store.run(slot, fn);
}

/** `zone` when it's a zone this runtime knows (an IANA name, "UTC"), else undefined. */
export function knownZone(zone: string | undefined): string | undefined {
  if (zone === undefined || zone === "" || zone.length > 64) return undefined;
  if (!/^[A-Za-z0-9_+\-/]+$/.test(zone)) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
    }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** The zone a request carries: its cookie's, else Cloudflare's guess from its address, else none. */
export function zoneOf(
  cookie: string | undefined,
  cf: string | undefined,
): string | undefined {
  let fromCookie: string | undefined;
  try {
    fromCookie = cookie === undefined ? undefined : decodeURIComponent(cookie);
  } catch {
    fromCookie = undefined;
  }
  return knownZone(fromCookie) ?? knownZone(cf);
}

/** Whether a Cookie header carries nothing but the zone (or nothing at all): a page that ignores the zone depends on nothing it sends. */
export function onlyZoneCookie(header: string | null): boolean {
  if (header === null) return true;
  return header
    .split(";")
    .map((c) => c.trim())
    .every((c) => c === "" || c.startsWith(`${ZONE_COOKIE}=`));
}
