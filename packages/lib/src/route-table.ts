// A Worker's exported route table, as one shape for every Worker (system-design.md, "Each route
// declares what it accepts"): each route says what claims it accepts beside how many subrequests it
// makes at most, a fixed number and never one that grows with anything (the charter). The root
// check reads every Worker's table and the DAG, and fails when a route accepts an issuer that can't
// reach it, or a client calls a route that doesn't accept its Worker. auth's and repo's tables
// (apps/auth/src/routes.ts, apps/repo/src/route-types.ts) have this shape already; this is its one
// copy. A route's handler passes the same `service(...)` value's Accept to requireService.
import type { Accept, IssuerName } from "./claims.ts";

/** What a route accepts. A route lists every caller it serves; anything else is refused. */
type RouteAccepts =
  /** No Authorization: a signed-out caller reaching a route that takes one. */
  | { readonly kind: "anonymous" }
  /** auth's principal seal, bare. */
  | { readonly kind: "principal" }
  /** A raw credential (auth's exchange routes only: verify, sign in, sign out). */
  | { readonly kind: "raw" }
  /** A runner's seal from auth. */
  | { readonly kind: "runner" }
  /** A CI job's claims from repo. */
  | { readonly kind: "job" }
  /** A running CI job's report claims from the engine: its own calls home, and no other route. */
  | { readonly kind: "report" }
  /** A pack grant from repo (the engine's routes, and RepoService's code reads). */
  | { readonly kind: "packs" }
  /** Service claims from one of these issuers, for this purpose. */
  | ({ readonly kind: "service" } & Accept);

type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Rows a use may read and write in its object's storage, at most (MECHANISMS.md rule 1): what Durable
 * Objects bill, counted as the runtime counts it (lib/row-meter.ts; an index entry is a row, and so
 * is each setAlarm). A constant: a use that touches a list is budgeted per page of fixed size, never
 * per item in history. tests/system/rows.test.ts holds each use to it.
 */
interface RowCeiling {
  readonly read: number;
  readonly written: number;
}

/**
 * A Domain class's own rows, apart from any route's or message's: what every request pays before
 * its route's work (the schema's version row once a wake, and the queue's look at what's due; MECHANISMS.md
 * rule 2 takes it to at most 2 read and none written), what an alarm reads and writes outside the messages
 * it runs, and, where the class has them, its WebSocket handlers and RPC methods. A route's `rows`
 * is its own work on top of `request`.
 */
interface ObjectRows {
  readonly request: RowCeiling;
  readonly alarm: RowCeiling;
  readonly other?: RowCeiling | undefined;
}

/** One route of a Worker's table. */
interface Route {
  /** The aspect that serves it. */
  readonly aspect: string;
  readonly method: RouteMethod;
  /** The path within the object, or the Worker's for a service route; `:name` is a segment parameter. */
  readonly path: string;
  readonly accepts: readonly RouteAccepts[];
  /** Subrequests the route makes at most: outgoing fetches, DO calls, D1, R2, KV, Cache API and Queue sends. */
  readonly subrequests: number;
  /**
   * A Domain route's own rows at most, past its class's `request` rows (ObjectRows). Required of
   * every use tests/system/rows.test.ts reaches; the rest are declared as their mechanisms are rebuilt.
   */
  readonly rows?: RowCeiling | undefined;
  readonly summary: string;
  /**
   * A stopped agent may still call it, though it isn't a GET: it only reads, saves the agent's work
   * (can() holds that to its own new ended/ branch), or records what the agent already spent.
   */
  readonly whileStopped?: true;
}

const PATTERN_CHARS = /[.*+?^${}()|[\]\\]/g;

/** Which requests of `routes` a stopped agent may still make (getAuthClaims's `whileStopped`). */
function whileStoppedOf(
  routes: readonly Route[],
): (method: string, path: string) => boolean {
  const open = routes
    .filter((route) => route.whileStopped === true)
    .map((route) => ({
      method: route.method,
      path: new RegExp(
        "^" +
          route.path
            .split("/")
            .map((s) =>
              s.startsWith(":") ? "[^/]+" : s.replace(PATTERN_CHARS, "\\$&"),
            )
            .join("/") +
          "$",
      ),
    }));
  return (method, path) =>
    open.some((route) => route.method === method && route.path.test(path));
}

/** A queue a Worker consumes, and what one message costs. */
interface RouteConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  readonly subrequestsPerMessage: number;
  readonly summary: string;
}

const anonymous: RouteAccepts = { kind: "anonymous" };
const principal: RouteAccepts = { kind: "principal" };
const raw: RouteAccepts = { kind: "raw" };
const runner: RouteAccepts = { kind: "runner" };
const job: RouteAccepts = { kind: "job" };
const report: RouteAccepts = { kind: "report" };
const packs: RouteAccepts = { kind: "packs" };

/** Service claims from `iss` for `purpose`. */
const service = (
  iss: readonly IssuerName[],
  purpose: string,
): RouteAccepts => ({
  kind: "service",
  iss,
  purpose,
});

/** The fronts: the Workers that turn an outside request into calls. */
const FRONTS: readonly IssuerName[] = ["api", "mcp", "web", "git"];

/** The most subrequests any route or consumer of a table makes in one invocation. */
function maxSubrequests(
  routes: readonly Route[],
  consumers: readonly RouteConsumer[],
): number {
  return Math.max(
    0,
    ...routes.map((route) => route.subrequests),
    ...consumers.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
  );
}

/**
 * The routes of one table that a request can't reach: an earlier one has the same method and the same
 * path but for its parameters' names (`/grants/:accountId` before `/grants/:repoId`). Each as
 * `<method> <earlier> hides <later>`. A parameter's pattern counts, since it can tell two apart.
 */
function hiddenRoutes(
  routes: readonly Pick<Route, "method" | "path">[],
): string[] {
  const first = new Map<string, string>();
  return routes.flatMap(({ method, path }) => {
    const shape = method + " " + path.replace(/:[A-Za-z_]\w*/g, ":");
    const earlier = first.get(shape);
    if (earlier !== undefined) return [`${method} ${earlier} hides ${path}`];
    first.set(shape, path);
    return [];
  });
}

export type {
  ObjectRows,
  Route,
  RowCeiling,
  RouteAccepts as Accepts,
  RouteConsumer as Consumer,
  RouteMethod as Method,
};
export {
  FRONTS,
  anonymous,
  hiddenRoutes,
  job,
  maxSubrequests,
  packs,
  principal,
  raw,
  report,
  runner,
  service,
  whileStoppedOf,
};
