// GitHub's rate-limit answers (docs/api/rate-limits.md), in api only: the X-RateLimit-* headers on
// every /api/v3 answer whose caller was charged, the primary limit's 403 and the secondary's 429 in
// GitHub's words, and GET /rate_limit. auth counts (its POST /rate/charge, or verify's charge on a
// seal-cache miss) and answers a RateState; this module only puts it on the wire.
//
// The state is kept per request, keyed by the Request itself, so the caller is charged where it is
// authenticated and the headers are stamped once, in handleApiRequest, on success and error alike.
import type { State as RateState } from "@githost/lib/ratelimit";
import { ANON_PERIOD_S } from "@githost/lib/shed";
import { json } from "./rest-http.ts";

/** An anonymous caller's limit a window: AnonLimiter's (60 per 60 s). */
const ANON_LIMIT = 60;

const DOCS_PRIMARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api";
const DOCS_SECONDARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits";

/** Who was charged: an account (by id, for GitHub's message) or an address. */
type Charged =
  | { readonly kind: "account"; readonly id: number | undefined }
  | { readonly kind: "anonymous" };

interface Charge {
  readonly who: Charged;
  readonly rate: RateState;
}

const charges = new WeakMap<Request, Charge>();

/** Record what `request` was charged, for its headers. */
function recordRate(request: Request, who: Charged, rate: RateState): void {
  charges.set(request, { who, rate });
}

/** The state recorded for `request`, if it was charged. */
function rateOf(request: Request): RateState | undefined {
  return charges.get(request)?.rate;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * An anonymous caller's state, from the limiter's yes or no (`ok`): it counts nowhere we can read,
 * so only the limit, the window's end and, on a refusal, nothing remaining are known.
 */
function anonymousRate(ok: boolean, now: number): RateState {
  const s = seconds(now);
  const reset = s - (s % ANON_PERIOD_S) + ANON_PERIOD_S;
  const bucket = (limit: number) => ({
    limit,
    used: ok ? 0 : limit,
    remaining: ok ? limit : 0,
    reset,
  });
  return {
    core: bucket(ANON_LIMIT),
    graphql: bucket(0),
    web: bucket(0),
    resource: "core",
    refused: ok ? null : "primary",
    retryAfter: ok ? 0 : Math.max(1, reset - s),
  };
}

/**
 * GitHub's X-RateLimit-* headers (and Retry-After on a refusal). An anonymous caller gets Remaining
 * and Used only on a refusal, since the limiter says nothing else.
 */
function rateHeaders(charge: Charge): Record<string, string> {
  const { rate, who } = charge;
  const resource = rate.resource === "web" ? "core" : rate.resource;
  const b = rate[resource];
  const out: Record<string, string> = { "X-RateLimit-Limit": String(b.limit) };
  if (who.kind === "account" || rate.refused !== null) {
    out["X-RateLimit-Remaining"] = String(
      rate.refused === "primary" ? 0 : b.remaining,
    );
    out["X-RateLimit-Used"] = String(b.used);
  }
  out["X-RateLimit-Reset"] = String(b.reset);
  out["X-RateLimit-Resource"] = resource;
  if (rate.refused !== null) out["Retry-After"] = String(rate.retryAfter);
  return out;
}

/** A refusal by the account's or the address's limit: thrown, and answered in GitHub's words. */
class RateRefused extends Error {
  readonly status: number;
  readonly documentationUrl: string;
  constructor(who: Charged, rate: RateState) {
    const secondary = rate.refused === "secondary";
    super(
      secondary
        ? "You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include the request ID."
        : who.kind === "anonymous"
          ? "API rate limit exceeded for your IP address. (But here's the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.)"
          : "API rate limit exceeded for user ID " +
            String(who.id ?? 0) +
            ". If you reach out to GitHub Support for help, please include the request ID.",
    );
    this.name = "RateRefused";
    this.status = secondary ? 429 : 403;
    this.documentationUrl = secondary ? DOCS_SECONDARY : DOCS_PRIMARY;
  }
}

/** Record a refused charge and throw its refusal. */
function refuseRate(request: Request, who: Charged, rate: RateState): never {
  recordRate(request, who, rate);
  throw new RateRefused(who, rate);
}

/** Record the charge and throw its refusal, if it was refused. */
function enforceRate(request: Request, who: Charged, rate: RateState): void {
  if (rate.refused !== null) refuseRate(request, who, rate);
  recordRate(request, who, rate);
}

/** A refusal as GitHub answers it. */
function refusedResponse(error: RateRefused): Response {
  return json(
    {
      message: error.message,
      documentation_url: error.documentationUrl,
      status: String(error.status),
    },
    error.status,
  );
}

/** `response` with the request's rate headers, if it was charged. */
function withRateHeaders(request: Request, response: Response): Response {
  const charge = charges.get(request);
  if (charge === undefined) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(rateHeaders(charge)))
    headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** GET /rate_limit's body: the caller's buckets, in GitHub's shape. */
function rateLimitBody(rate: RateState): unknown {
  return {
    resources: { core: rate.core, graphql: rate.graphql },
    rate: rate.core,
  };
}

export type { Charged };
export {
  anonymousRate,
  enforceRate,
  rateHeaders,
  rateLimitBody,
  rateOf,
  RateRefused,
  recordRate,
  refuseRate,
  refusedResponse,
  withRateHeaders,
};
