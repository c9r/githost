// GitHub's rate-limit answers (docs/api/rate-limits.md), in api only: the X-RateLimit-* headers on
// every /api/v3 answer whose caller was charged, the primary limit's 403 and the secondary's 429 in
// GitHub's words, and GET /rate_limit. auth counts (its POST /rate/charge, or verify's charge on a
// seal-cache miss) and answers a RateState; this module only puts it on the wire.
//
// The state is kept per request, keyed by the Request itself, so the caller is charged where it is
// authenticated and the headers are stamped once, in handleApiRequest, on success and error alike.
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import { ANON_PERIOD_S } from "@githost/lib/shed";
import { json } from "./rest-http.ts";

/** An anonymous caller's limit a window: AnonLimiter's (60 per 60 s). */
const ANON_LIMIT = 60;

const DOCS_PRIMARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api";
const DOCS_SECONDARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits";

/** Who was charged: an account (by id, for GitHub's message), a CI job by its token, or an address. */
type Charged =
  | {
      readonly kind: "account";
      readonly id: number | undefined;
      // Who it is, for the request's log line (requestLine); unknown when refused before a seal.
      readonly login: string | undefined;
      readonly owner: number | null | undefined;
    }
  | { readonly kind: "job" }
  | { readonly kind: "anonymous" };

interface Charge {
  readonly who: Charged;
  readonly rate: RateState;
}

/** Charges a conditional request's cost once it's known: auth's POST /rate/late, one subrequest. */
type LateCharge = () => Promise<void>;

const charges = new WeakMap<Request, Charge>();
const lates = new WeakMap<Request, LateCharge>();

/**
 * `meter` for `request`: a conditional read (If-None-Match or If-Modified-Since) is free until its
 * answer is known, and refused once nothing remains; settleRate charges it unless that's a 304.
 */
function meterFor(request: Request, meter: Meter): Meter {
  const conditional =
    !meter.write &&
    meter.cost > 0 &&
    (request.headers.has("if-none-match") ||
      request.headers.has("if-modified-since"));
  return conditional ? { ...meter, cost: 0, conditional: true } : meter;
}

/** Record how `request`, a conditional one, is charged if its answer isn't a 304. */
function recordLate(request: Request, late: LateCharge): void {
  lates.set(request, late);
}

/** Record what `request` was charged, for its headers. */
function recordRate(request: Request, who: Charged, rate: RateState): void {
  charges.set(request, { who, rate });
}

/**
 * The request's log line: who made it (never a credential), what it asked and how it was answered,
 * and what it was charged. One per request, so an hour's requests can be summed by caller or by
 * owner (the owner's shared bucket is sized from them). The path goes without its query.
 */
function requestLine(
  request: Request,
  status: number,
): Record<string, string | number | null> {
  const charge = charges.get(request);
  const who = charge?.who;
  const rate = charge?.rate;
  return {
    front: "api",
    method: request.method,
    path: new URL(request.url).pathname,
    status,
    caller: who?.kind ?? "unauthenticated",
    id: who?.kind === "account" ? (who.id ?? null) : null,
    login: who?.kind === "account" ? (who.login ?? null) : null,
    owner: who?.kind === "account" ? (who.owner ?? null) : null,
    resource: rate?.resource ?? null,
    used:
      rate === undefined
        ? null
        : rate[rate.resource === "web" ? "core" : rate.resource].used,
    refused: rate?.refused ?? null,
  };
}

/** The state recorded for `request`, if it was charged. */
function rateOf(request: Request): RateState | undefined {
  return charges.get(request)?.rate;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * An anonymous caller's state, from the limiter's yes or no (`ok`): it counts nowhere we can read,
 * so only the limit (AnonLimiter's, or the one it was charged to), the window's end and, on a refusal, nothing remaining are known.
 */
function anonymousRate(
  ok: boolean,
  now: number,
  anonLimit = ANON_LIMIT,
): RateState {
  const s = seconds(now);
  const reset = s - (s % ANON_PERIOD_S) + ANON_PERIOD_S;
  const bucket = (limit: number) => ({
    limit,
    used: ok ? 0 : limit,
    remaining: ok ? limit : 0,
    reset,
  });
  return {
    core: bucket(anonLimit),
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
  if (who.kind !== "anonymous" || rate.refused !== null) {
    out["X-RateLimit-Remaining"] = String(
      rate.refused === "primary" || rate.refused === "owner" ? 0 : b.remaining,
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
        : rate.refused === "owner" && who.kind === "account"
          ? // The bucket an owner's agents share (auth's ratelimit-ops.ts), not the agent's own.
            "API rate limit exceeded for the owner of user ID " +
            String(who.id ?? 0) +
            ": this hour's requests by all of its owner's agents, which share one bucket, have used it. The agent's own limit still has room. A site administrator can raise the owner's limit."
          : who.kind === "anonymous"
            ? "API rate limit exceeded for your IP address. (But here's the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.)"
            : "API rate limit exceeded for " +
              (who.kind === "job"
                ? "this job's GITHUB_TOKEN"
                : "user ID " + String(who.id ?? 0)) +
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
      code: "rate_limited",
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

/** `rate` with one more used of the bucket it was charged to. */
function plusOne(rate: RateState): RateState {
  const b = rate[rate.resource];
  return {
    ...rate,
    [rate.resource]: {
      ...b,
      used: b.used + 1,
      remaining: Math.max(0, b.remaining - 1),
    },
  };
}

/**
 * The request's answer with its rate headers, its cost settled: a conditional request that didn't
 * answer 304 is charged now, by `after` (the runtime's waitUntil), and its headers count it
 * already. Best effort, as documented: if that call is lost, one request goes uncharged.
 */
function settleRate(
  request: Request,
  response: Response,
  after: (work: Promise<void>) => void,
): Response {
  const late = lates.get(request);
  const charge = charges.get(request);
  if (
    late !== undefined &&
    charge !== undefined &&
    charge.rate.refused === null &&
    response.status !== 304
  ) {
    recordRate(request, charge.who, plusOne(charge.rate));
    after(
      late().catch((error: unknown) => {
        console.error("A conditional request's late charge failed", error);
      }),
    );
  }
  return withRateHeaders(request, response);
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
  meterFor,
  rateHeaders,
  rateLimitBody,
  rateOf,
  RateRefused,
  recordLate,
  recordRate,
  refuseRate,
  refusedResponse,
  requestLine,
  settleRate,
};
