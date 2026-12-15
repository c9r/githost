// The rate-limit meter for one request (accounts/ratelimit.ts): /api/v3, /api/graphql, legacy
// /api/* and git transport each open one before dispatching (index.ts limited() for the last
// two; H4). The first credential check in the request (authorize.ts start()) takes it and passes
// it to the call it makes anyway (Account DO verify(), or for a job token Repo DO policy()), so
// counting costs no call of its own. Later checks in the same request (a handler authorizing
// another repository) don't charge again. Without a meter (/acceptance, internal calls) nothing
// is counted or refused; the web UI's reads take theirs at once (asUi), its writes don't.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Meter, RateState } from "../accounts/ratelimit";

/** Who was charged, so a conditional request that answers 200 can be charged afterwards. */
export type Charged =
  | { kind: "account"; login: string; tokenId: string | null }
  | {
      kind: "job";
      repo: string;
      job: { run: number; job: number; att: number };
    }
  | { kind: "admin" }
  | { kind: "anonymous" };

export interface MeterCtx {
  meter: Meter;
  taken: boolean;
  rate: RateState | undefined;
  who: Charged | undefined;
  /** The account's id, for GitHub's "API rate limit exceeded for user ID …". */
  userId: number | undefined;
  /**
   * Git: a request with no credential is charged to its IP only once it's served (a public
   * read), never for the 401 that asks git for credentials, which every authenticated git
   * command sends first. `anonIp`: the IP still to charge (authorize.ts chargeDeferred()).
   */
  deferAnon?: boolean | undefined;
  anonIp?: string | undefined;
}

const als = new AsyncLocalStorage<MeterCtx>();

/** The web UI's server side (index.ts UiApi, reached only by its service binding): never metered. */
const ui = new AsyncLocalStorage<true>();
export function asUi<T>(fn: () => T): T {
  return ui.run(true, fn);
}

export function metered<T>(meter: Meter, fn: (m: MeterCtx) => T): T {
  // Taken already when the UI reads (its GETs aren't charged, refused or reported: the page view
  // is, index.ts UiApi). The UI's writes (every form post) are charged as any client's (H4 3).
  const m: MeterCtx = {
    meter,
    taken: ui.getStore() === true && meter.resource !== "web" && !meter.write,
    rate: undefined,
    who: undefined,
    userId: undefined,
  };
  return als.run(m, () => fn(m));
}

/** The request's meter (GET /rate_limit reads what the charge said). */
export function currentMeter(): MeterCtx | undefined {
  return als.getStore();
}

/** The request's meter, once: the first credential check charges, later ones don't. */
export function takeMeter(): MeterCtx | undefined {
  const m = als.getStore();
  if (m === undefined || m.taken) return undefined;
  m.taken = true;
  return m;
}

export const DOCS_PRIMARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api";
export const DOCS_SECONDARY =
  "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits";

/** A refusal: primary 403, secondary 429 (with Retry-After), in GitHub's words. */
export class RateLimited extends Error {
  readonly status: number;
  readonly documentationUrl: string;
  constructor(readonly m: MeterCtx) {
    const r = m.rate!;
    const secondary = r.refused === "secondary";
    super(
      secondary
        ? "You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include the request ID."
        : m.who?.kind === "anonymous"
          ? "API rate limit exceeded for your IP address. (But here's the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.)"
          : m.who?.kind === "job"
            ? "API rate limit exceeded for installation. If you reach out to GitHub Support for help, please include the request ID."
            : `API rate limit exceeded for user ID ${m.userId ?? 0}. If you reach out to GitHub Support for help, please include the request ID.`,
    );
    this.status = secondary ? 429 : 403;
    this.documentationUrl = secondary ? DOCS_SECONDARY : DOCS_PRIMARY;
  }
}

/** Anonymous git's own limit's period, seconds (GitLimiter's `period`): a refusal's longest wait. */
export const GIT_PERIOD_S = 10;
/** Anonymous git's POSTs a period from one address (GitLimiter's `limit`, wrangler.jsonc). */
export const GIT_LIMIT = 300;
/** Anonymous git's conversations begun (GET info/refs) a period from one address (GitStartLimiter's). */
export const GIT_STARTS = 100;

/**
 * Anonymous git past its own per-address limit (auth/client.ts withinGitLimit): 429 with
 * Retry-After, in plain words git prints. Not the API's limit, so not the API's 403 or headers.
 */
export class GitLimited extends Error {
  readonly retryAfter: number;
  constructor(start: boolean, now = Date.now()) {
    const s = Math.floor(now / 1000);
    const retryAfter = Math.max(1, GIT_PERIOD_S - (s % GIT_PERIOD_S));
    super(
      start
        ? `This host begins at most ${GIT_STARTS} anonymous git clones, fetches or ls-remotes in ${GIT_PERIOD_S} s from one address. Try again in ${retryAfter} s, or sign in.`
        : `This host serves at most ${GIT_LIMIT} anonymous git requests in ${GIT_PERIOD_S} s from one address.`,
    );
    this.retryAfter = retryAfter;
  }
}

/** Throw if the meter's charge was refused. */
export function enforce(m: MeterCtx | undefined): void {
  // A page view's refusal is UiApi's to answer (as the page's 429), not the route's.
  if (m?.rate?.refused !== undefined && m.meter.resource !== "web")
    throw new RateLimited(m);
}

/** GitHub's X-RateLimit-* headers (and Retry-After on a refusal) from the meter's state. */
export function rateHeaders(m: MeterCtx): Record<string, string> {
  const r = m.rate;
  if (r === undefined) return {};
  const b = r[r.resource];
  const out: Record<string, string> = { "x-ratelimit-limit": String(b.limit) };
  // Anonymous callers: the binding says only yes or no, so Remaining and Used are sent on a refusal only.
  if (r.anonymous !== true || r.refused !== undefined) {
    out["x-ratelimit-remaining"] = String(
      r.refused === "primary" ? 0 : b.remaining,
    );
    out["x-ratelimit-used"] = String(b.used);
  }
  out["x-ratelimit-reset"] = String(b.reset);
  out["x-ratelimit-resource"] = r.resource;
  if (r.refused !== undefined) out["retry-after"] = String(r.retryAfter);
  return out;
}

/**
 * The core meter for one request outside /api/v3 and /api/graphql (legacy /api/*, git
 * transport): 1 per request, writes toward the secondary limit (H4 1, 2). `write`: whether it
 * changes something (git: receive-pack's POST).
 */
export function coreMeter(write: boolean): Meter {
  return { resource: "core", cost: 1, write, conditional: false };
}

/** The header the web UI sets on the first gateway call of each page it renders (honored only through UiApi). */
export const PAGE_VIEW_HEADER = "x-githost-page-view";
export const PAGE_VIEW: Meter = {
  resource: "web",
  cost: 1,
  write: false,
  conditional: false,
};
