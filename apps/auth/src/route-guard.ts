// The Account Domain's edge, driven by its route table (routes.ts), as repo's is: the request's
// method and path find the one row that serves it, with its `:name` parameters, and the caller is
// checked against that row's `accepts`. So the table that states who may call a route, and what it
// costs, also enforces the first half of it; ops check the rest (self, owner, chain, administrator)
// against the Account's own rows.
//
// auth's one difference: its exchange routes (verify, sign in with a token, sign out) take a raw
// credential, which only auth reads. A bearer that isn't a seal reaches a route only if the route
// accepts `raw`; everywhere else lib's getAuthClaims refuses it (401 `raw-token`).
import {
  getAuthClaims,
  type IssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { whileStoppedOf } from "@githost/lib/route-table";
import {
  ACCOUNT_ROUTES,
  SERVICE_ROUTES,
  type Accepts,
  type Route,
} from "./routes.ts";

/** What a stopped agent may still ask of auth, beside a GET: its tables' `whileStopped` routes. */
const whileStopped = whileStoppedOf([...ACCOUNT_ROUTES, ...SERVICE_ROUTES]);

/** The route a request matched, and its path parameters by name (percent-decoded). */
interface Matched<R extends RouteShape = Route> {
  readonly route: R;
  readonly params: Readonly<Record<string, string>>;
}

/** What matching needs of a row: its method and its path pattern. */
interface RouteShape {
  readonly method: string;
  readonly path: string;
}

/** Who is calling: opened claims, a raw credential (exchange routes only), or neither (anonymous). */
type Caller =
  | {
      readonly kind: "claims";
      readonly opened: OpenedClaims;
      /** The seal as presented, to pass on in auth's own service claims (signService's `on`). */
      readonly seal?: string | undefined;
    }
  | { readonly kind: "raw"; readonly credential: string }
  | { readonly kind: "anonymous" };

function segments(path: string): string[] {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? [] : trimmed.split("/");
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad-path",
      message: "Malformed percent-escape in the path",
    });
  }
}

/** The path's parameters if `pattern` matches it, else undefined. */
function matchPath(
  pattern: string,
  path: string,
): Record<string, string> | undefined {
  const want = segments(pattern);
  const got = segments(path);
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] ?? "";
    const g = decode(got[i] ?? "");
    if (w.startsWith(":")) params[w.slice(1)] = g;
    else if (w !== g) return undefined;
  }
  return params;
}

function literals(pattern: string): number {
  return segments(pattern).filter((s) => !s.startsWith(":")).length;
}

/**
 * The row serving `method` on `path`: 404 when no row has the path, 405 when rows have it but not
 * the method. Where a literal and a parameter both match, the row with more literal segments wins.
 */
function matchRoute<R extends RouteShape>(
  routes: readonly R[],
  method: string,
  path: string,
): Matched<R> {
  let best: Matched<R> | undefined;
  let pathKnown = false;
  for (const route of routes) {
    const params = matchPath(route.path, path);
    if (params === undefined) continue;
    pathKnown = true;
    if (route.method !== method) continue;
    if (best === undefined || literals(route.path) > literals(best.route.path))
      best = { route, params };
  }
  if (best !== undefined) return best;
  throw pathKnown
    ? new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      })
    : new HttpError({ status: 404, type: "not-found", message: "Not Found" });
}

const SEAL = /^v\d+\./;

/** The request's bearer, or undefined when it has no Authorization header. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  if (header === null) return undefined;
  return /^Bearer (.+)$/i.exec(header)?.[1]?.trim() ?? "";
}

/**
 * Who is calling `route`. A raw bearer is the caller only where the route accepts `raw`; a seal
 * opens with lib (addressed to auth); no Authorization is anonymous.
 */
async function readCaller(
  request: Request,
  route: Route,
  keys: IssuerKeys,
): Promise<Caller> {
  const bearer = bearerOf(request);
  if (bearer === undefined) return { kind: "anonymous" };
  if (
    !SEAL.test(bearer) &&
    route.accepts.some((a) => a.kind === "raw") &&
    bearer !== ""
  )
    return { kind: "raw", credential: bearer };
  const opened = await getAuthClaims(request, {
    keys,
    self: "auth",
    whileStopped,
  });
  return opened === undefined
    ? { kind: "anonymous" }
    : { kind: "claims", opened, seal: bearer };
}

function accepted(a: Accepts, caller: Caller): boolean {
  switch (a.kind) {
    case "anonymous":
      return true;
    case "raw":
      return caller.kind === "raw";
    case "principal":
      return (
        caller.kind === "claims" &&
        (caller.opened.claims.kind === "user" ||
          caller.opened.claims.kind === "agent" ||
          caller.opened.claims.kind === "connector")
      );
    case "runner":
      return caller.kind === "claims" && caller.opened.claims.kind === "runner";
    case "job":
      return (
        caller.kind === "claims" &&
        caller.opened.iss === "repo" &&
        caller.opened.claims.kind === "job"
      );
    case "dispatch":
    case "report":
    case "packs":
      return false;
    case "service":
      return (
        caller.kind === "claims" &&
        caller.opened.claims.kind === "service" &&
        a.iss.includes(caller.opened.iss) &&
        caller.opened.claims.purpose === a.purpose
      );
  }
}

/**
 * The caller is one the route accepts: else 401 for no credential at all (bad credentials on an
 * exchange route), and 403 for claims the route doesn't take.
 */
function requireAccepted(route: Route, caller: Caller): void {
  if (route.accepts.some((a) => accepted(a, caller))) return;
  // An exchange route takes a raw credential and nothing else: any other bearer, a seal included,
  // is the same bad credentials as a wrong token.
  if (route.accepts.every((a) => a.kind === "raw"))
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: "Bad credentials",
    });
  throw caller.kind === "anonymous"
    ? new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Requires authentication",
      })
    : new HttpError({
        status: 403,
        type: "forbidden",
        message: "This route takes other claims",
      });
}

/**
 * The person a front's service claim acts for: `for` their id (api, having checked a credential),
 * or `on` their own seal (web, on the signed-in person's session): a person's, with no token limits,
 * as account-service's creatorOf takes it. Undefined for anything else: an agent's seal, a
 * fine-grained token's, a job's, no one.
 */
function personActedFor(caller: Caller): number | undefined {
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "service")
    return undefined;
  const { acting } = caller.opened.claims;
  if (acting.kind === "for") return acting.id;
  if (
    acting.kind === "on" &&
    acting.claims.kind === "user" &&
    acting.claims.token === null &&
    acting.claims.session === null
  )
    return acting.claims.id;
  return undefined;
}

/**
 * What takes the person, signed in to githost themselves: a new way to be someone (a personal token,
 * a connected app, another sign-in method, a sign-in link), or the end of one. 403 for a token, a web
 * session a token opened, or a connector, so nothing a leaked token does in someone's name outlives
 * revoking it. `what` says what it takes the person for, as a sentence.
 */
const signInRequired = (what: string): HttpError =>
  new HttpError({
    status: 403,
    type: "sign-in-required",
    message: what + " A token, or a session opened with one, can't",
  });

/**
 * The person a front's service claim acts `on`, when their seal is of a session they signed in to;
 * 403 otherwise, and for a claim only `for` an id, which can't say what the person presented.
 */
function requireSignedInFor(caller: Caller, what: string): number {
  const acting =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims.acting
      : undefined;
  if (
    acting?.kind !== "on" ||
    acting.claims.kind !== "user" ||
    acting.claims.credential.kind !== "signed-in"
  )
    throw signInRequired(what);
  return acting.claims.id;
}

export type { Caller, Matched };
export {
  bearerOf,
  matchRoute,
  personActedFor,
  readCaller,
  requireAccepted,
  requireSignedInFor,
  signInRequired,
};
