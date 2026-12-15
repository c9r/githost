// The engine Worker's route table (lib's route-table.ts; program system-design.md, "Depth and
// subrequests, by construction"): what one invocation of each of its entries makes at most.
// EngineService (index.ts, service.ts) serves repo's streams and storage; EngineDomain
// (engine-domain.ts) fronts each repository's Container; EngineEgress (egress.ts) is the
// Container's way out, one R2 call per request. config's `limits.subrequests` for the engine is the
// most of these (resources.ts). Plain data: config reads it, and the code takes its caps from here,
// so a bound can't drift from what the code does.
//
// EngineDomain's bounds are dominated by the Container's start: each call to the Container may
// start it first and ask /health until it answers, up to HEALTH_TRIES times. Fixed, but large:
// program notebooks/subrequest-bounds.md has it as plat-pack's to shrink.
import {
  maxSubrequests,
  packs,
  type Method,
  type Route,
} from "@githost/lib/route-table";

/** Most packs a streamed clone concatenates: RepoDomain plans a stream only up to this many. */
const MAX_CONCAT = 8;

/** How many times a Container's start asks /health before giving up (100 ms apart). */
const HEALTH_TRIES = 300;

/**
 * One call to the Container (engine-domain.ts send): the call, after a start's three control calls
 * (interceptOutboundHttp, start, setInactivityTimeout; counted, though Cloudflare may not) and its
 * health checks. Locally the native stand-in takes 1.
 */
const SEND = 1 + 3 + HEALTH_TRIES;

/** A forwarded call (engine-domain.ts forward): the packs to forget, when any, then the call. */
const FORWARD = 2 * SEND;

const SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/concat",
    accepts: [packs],
    subrequests: MAX_CONCAT,
    summary:
      "The grant's packs back to back: one ranged R2 get each, at most MAX_CONCAT.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/tmp",
    accepts: [packs],
    subrequests: 3,
    summary:
      "A tmp object streamed and dropped: its get, then its delete (twice when a cancel races a failing pull).",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/delete",
    accepts: [packs],
    subrequests: 1,
    summary: "One batched R2 delete of at most MAX_DELETE keys.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/list",
    accepts: [packs],
    subrequests: 1,
    summary: "One R2 list page; the caller pages, one invocation each.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/put",
    accepts: [packs],
    subrequests: 1,
    summary: "One R2 put of a framed pack of at most MAX_PUT bytes.",
  },
];

const DOMAIN_ROUTES: readonly Route[] = [
  ...(["receive-pack", "upload-pack", "warm"] as const).map(
    (action): Route => ({
      aspect: "engine",
      method: "POST",
      path: "/" + action,
      accepts: [packs],
      subrequests: FORWARD,
      summary: "Forwarded to the repository's Container (FORWARD).",
    }),
  ),
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A code read, forwarded to the Container (FORWARD); archive's is below.",
  },
  {
    aspect: "code",
    method: "POST",
    path: "/code/archive",
    accepts: [packs],
    subrequests: 2 * (FORWARD + 1) + 1,
    summary:
      "Built, then once more forced if its tmp object is gone: each pass a FORWARD and an R2 head; then the get it streams.",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs",
    accepts: [packs],
    subrequests: FORWARD + 1,
    summary:
      "202, then in waitUntil: the job forwarded (FORWARD) and its report sent to githost-pack-jobs (1).",
  },
];

/** EngineEgress: the Container's calls out, each its own invocation and one R2 call. */
const EGRESS_PATHS: readonly (readonly [Method, string])[] = [
  ["GET", "/internal/imports/:repo/:id"],
  ["GET", "/internal/:space/:key"],
  ["PUT", "/internal/:space/:key"],
  ["DELETE", "/internal/:space/:key"],
  ["POST", "/internal/:space/:key/uploads"],
  ["PUT", "/internal/:space/:key/uploads/:id/:n"],
  ["POST", "/internal/:space/:key/uploads/:id/complete"],
  ["DELETE", "/internal/:space/:key/uploads/:id"],
];
const EGRESS_ROUTES: readonly Route[] = EGRESS_PATHS.map(
  ([method, path]): Route => ({
    aspect: "egress",
    method,
    path,
    // The Container's egress token, minted by EngineDomain for the call it serves (egress-auth.ts):
    // no platform caller reaches it.
    accepts: [],
    subrequests: 1,
    summary: "One R2 call, under the call's egress token.",
  }),
);

const ENGINE_ROUTES: readonly Route[] = [
  ...SERVICE_ROUTES,
  ...DOMAIN_ROUTES,
  ...EGRESS_ROUTES,
];

/** The engine's `limits.subrequests`: its worst route. */
function engineMaxSubrequests(): number {
  return maxSubrequests(ENGINE_ROUTES, []);
}

export {
  DOMAIN_ROUTES,
  EGRESS_ROUTES,
  ENGINE_ROUTES,
  HEALTH_TRIES,
  MAX_CONCAT,
  SERVICE_ROUTES,
  engineMaxSubrequests,
};
