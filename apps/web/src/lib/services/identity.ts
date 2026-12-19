// Who a page is for: the session cookie turned into a seal and a viewer by auth, once per request.
//
// The cookie is opaque here. Its text goes to auth's verify on the Account it names, which answers
// the seal (for repo and auth), who it is, and for a web session a display-only `viewer` hint (the
// header's "administrator"; it decides only whether a link shows, and every admin route asks auth
// itself). Verify also charges the page view to the account's own `web` bucket.
//
// The shed (platform-lead, 2026-12-15): a credential earns a bucket of its own only once it verifies.
// The router sheds presented Authorization headers, not cookies, so web sheds cookies itself: a
// cookie that names no account, or that auth refuses, is charged to the caller's address on the
// AnonLimiter, the bucket anonymous API calls use (strangers' page views have PageLimiter, apart). An address that has gone over is remembered by
// this isolate until the limiter's period ends, and its cookies are refused without asking auth, so
// a client sending a fresh random cookie each time costs auth at most one verify per isolate per
// period once it's over, and never gets a bucket of its own.

import type * as Credential from "@githost/auth/credential";
import {
  BAD_CREDENTIALS,
  endedAgentMessage,
  verifiable,
} from "@githost/auth/credential";
import { verifyCredential } from "@githost/auth/credential-client";
import type { DomainStub } from "@githost/lib/domain-fetch";
import { addressKey } from "@githost/lib/client-ip";
import { HttpError } from "@githost/lib/http-error";
import { isChangeover } from "../changeover.ts";
import type * as Rate from "@githost/lib/ratelimit";

/** Whether auth's 401 says the credential itself is no good, which is all that drops a cookie. */
const endsCookie = (e: HttpError): boolean =>
  e.type === BAD_CREDENTIALS.type || endedAgentMessage(e) !== undefined;

/** A rate-limit binding as web uses it: AnonLimiter, PageLimiter or RawLimiter (config/resources.ts). */
export interface AnonLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The address limiters' period, seconds: how long an address that went over is refused (config/resources.ts). */
export const ANON_PERIOD_S = 60;

export type ViewerKind = "agent" | "user";

/** The signed-in viewer as the header and pages read it (lib/api.ts Me's shape). */
export interface Viewer {
  name: string;
  kind: ViewerKind;
  /** Display only: whether instance links show. Never a permission. */
  admin: boolean;
  /** Display only: they signed in themselves, rather than with a token, which may make no token. */
  signedIn: boolean;
  accountId: number;
}

export type Identity =
  /** Signed in: the seal every repo and auth call carries, and who it is. */
  | { kind: "viewer"; viewer: Viewer; seal: string }
  /** Nobody: no cookie, or one that names no live session (then `dropCookie`). */
  | { kind: "anonymous"; dropCookie: boolean }
  /** Over a limit: the page is a 429 with this Retry-After. */
  | { kind: "limited"; retryAfter: number; by: "account" | "address" }
  /** A token in Authorization (a download's) that auth refused: 401, as the API answers it. */
  | { kind: "refused"; message: string };

/** auth's Account namespace, as its clients call it. */
export interface AccountNamespace {
  getByName(name: string): DomainStub;
}

export interface IdentityDeps {
  AccountDomain: AccountNamespace;
  AnonLimiter: AnonLimiter;
  /** Counts one subrequest (the page's Budget). */
  spend(what: string): void;
  now: number;
  /** Addresses this isolate has seen go over, and until when (ms): the middleware's one map. */
  over: Map<string, number>;
}

/** An address as the anonymous limits count it: IPv4 whole, IPv6 by its /64 (lib's, which every front uses). */
export { addressKey };

/** The most addresses remembered; past it the memory starts again (it's only a saving). */
const OVER_MAX = 10_000;

function isOver(over: Map<string, number>, key: string, now: number): boolean {
  const until = over.get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  over.delete(key);
  return false;
}

/** Which of web's address limiters a charge is on, by its binding's name. */
export type AddressLimiter = "AnonLimiter" | "PageLimiter" | "RawLimiter";

/**
 * Charge `key` one request on `limiter`: whether it's still under. Every web binds all three
 * (resources.ts). A limiter that fails refuses (fails closed, as main's did, client.ts): a stranger
 * is never served unlimited. The address isn't held for it, so the next request asks again.
 */
export async function chargeAddress(
  key: string,
  limiter: { name: AddressLimiter; binding: AnonLimiter },
  deps: Pick<IdentityDeps, "spend" | "now" | "over">,
): Promise<boolean> {
  deps.spend(limiter.name);
  let ok = true;
  try {
    ok = (await limiter.binding.limit({ key })).success;
  } catch {
    return false;
  }
  if (!ok) {
    if (deps.over.size >= OVER_MAX) deps.over.clear();
    deps.over.set(key, deps.now + ANON_PERIOD_S * 1000);
  }
  return ok;
}

/**
 * One log line for a request an address limiter refused (web logs nothing else of it, and
 * Cloudflare's invocation logs are off), so refusals can be counted by limiter: which one, the
 * route's pattern, and the request's id. Never the address or a path.
 */
export function limitedLine(o: {
  limiter: AddressLimiter;
  route: string;
  rid: string;
}): string {
  return `web limited: limiter=${o.limiter} route=${o.route} rid=${o.rid}`;
}

/**
 * The meter a page's verify charges: a page view on the `web` bucket for a GET or HEAD; any other
 * method is a form's write, charged as an API client's write is (one unit of `core`, and the
 * secondary write limit), as main charged the web UI's writes (H4 3). Past either, verify answers
 * no seal and the page is 429.
 */
/** A download read on a token, charged as an API client's read is: one unit of `core`. */
export const TOKEN_METER: Rate.Meter = {
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
};

/**
 * The token an Authorization header presents, as the API and git read one: `Bearer <t>` or
 * `token <t>`, or Basic's password (its user when the password is empty). Null for none or
 * anything else.
 */
export function tokenOf(authorization: string | null): string | null {
  if (authorization === null) return null;
  const m = /^(bearer|token|basic)\s+(\S+)$/i.exec(authorization.trim());
  if (m === null) return null;
  const [, scheme = "", value = ""] = m;
  if (scheme.toLowerCase() !== "basic") return value;
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  const user = colon < 0 ? decoded : decoded.slice(0, colon);
  const pass = colon < 0 ? "" : decoded.slice(colon + 1);
  const token = pass !== "" ? pass : user;
  return token === "" ? null : token;
}

export function pageMeter(method: string): Rate.Meter {
  return method === "GET" || method === "HEAD"
    ? { resource: "web", cost: 1, write: false, conditional: false }
    : { resource: "core", cost: 1, write: true, conditional: false };
}

function viewerOf(v: Credential.Verified): Viewer {
  return {
    name: v.principal.login,
    kind: v.principal.type === "Bot" ? "agent" : "user",
    admin: v.viewer?.siteAdmin ?? false,
    signedIn: v.viewer?.signedIn ?? false,
    accountId: v.principal.accountId,
  };
}

/** Seconds a refused verify says to wait: its own retryAfter, or the primary bucket's reset, or a minute. */
function retryOf(rate: Rate.State | null, now: number): number {
  if (rate === null) return 60;
  if (rate.retryAfter > 0) return rate.retryAfter;
  const reset = rate[rate.resource].reset;
  const s = Math.ceil(reset - now / 1000);
  return s > 0 ? s : 60;
}

/**
 * Who `cookie` (the session cookie's value, or null) is, for a request from `ip`. One subrequest to
 * auth for a cookie that may be a session; one more to the limiter when it's refused.
 */
export async function identify(
  request: {
    cookie: string | null;
    ip: string | null;
    method: string;
    rid: string;
    /**
     * Whether `cookie` is a token from Authorization rather than the session cookie: a download's
     * (raw, archives, release assets), which takes any credential the API takes, as main's did.
     * Charged to `core`, as the API charges it, and refused with a 401 rather than dropped.
     */
    token: boolean;
  },
  deps: IdentityDeps,
): Promise<Identity> {
  const { token, cookie } = request;
  if (cookie === null || cookie === "")
    return { kind: "anonymous", dropCookie: false };
  const key = addressKey(request.ip);
  if (isOver(deps.over, key, deps.now))
    return { kind: "limited", retryAfter: ANON_PERIOD_S, by: "address" };
  const refused = async (message = "Bad credentials"): Promise<Identity> =>
    (await chargeAddress(
      key,
      { name: "AnonLimiter", binding: deps.AnonLimiter },
      deps,
    ))
      ? token
        ? { kind: "refused", message }
        : { kind: "anonymous", dropCookie: true }
      : { kind: "limited", retryAfter: ANON_PERIOD_S, by: "address" };
  // A cookie that names no account is refused here, as auth would refuse it, without asking.
  const named = verifiable(cookie);
  if (named === null) return refused();
  let v: Credential.Verified;
  try {
    deps.spend("auth verify");
    const verify = () =>
      verifyCredential(
        { AccountDomain: deps.AccountDomain, token: cookie },
        { accountId: named.accountId },
        {
          aud: ["repo", "auth"],
          rid: request.rid,
          meter: token ? TOKEN_METER : pageMeter(request.method),
          // A page's cookie: the one verify an agent's browser session passes. A download's
          // Authorization isn't a page's, so never takes one.
          ...(token ? {} : { page: true as const }),
        },
      );
    // Mid-deploy, auth's answer can be lib's changeover (lib/changeover.ts): wait it out once, one more
    // call, and if it stands the page says githost is updating.
    v = await verify().catch(async (e: unknown) => {
      if (!isChangeover(e)) throw e;
      deps.spend("auth verify, after a changeover");
      await new Promise((r) =>
        setTimeout(r, Math.min(e.retryAfter ?? 1, 5) * 1000),
      );
      return verify();
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 401) throw e;
    // Only auth's own word that the credential is no good drops the cookie: bad credentials, or an
    // agent that's ended. Any other 401 on the way (a seal or a route refused while something
    // changes over) says nothing about the session, so this request goes signed out and the
    // cookie stays for the next: losing it would sign its person out for good over a passing fault.
    if (!endsCookie(e)) {
      console.error(
        "identity: auth's verify answered 401 " +
          String(e.type) +
          " for a session cookie; kept: " +
          e.message,
      );
      return { kind: "anonymous", dropCookie: false };
    }
    // Refused: no bucket of its own, so it's charged to the address.
    return refused(endedAgentMessage(e));
  }
  // A web page takes only a web session, a person's or an agent's browser session (docs/api/runners.md,
  // whose verify checked its session still runs): any other credential in the cookie is dropped,
  // unspent. A download's token may be any the API takes.
  if (v.kind !== "s" && v.kind !== "w" && !token)
    return { kind: "anonymous", dropCookie: true };
  if (v.seal === null)
    return {
      kind: "limited",
      retryAfter: retryOf(v.rate, deps.now),
      by: "account",
    };
  return { kind: "viewer", viewer: viewerOf(v), seal: v.seal };
}
