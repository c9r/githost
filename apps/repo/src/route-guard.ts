// A Domain's edge, driven by its route table: the request's method and path find the one row that
// serves it, with its `:name` parameters, and the claims are checked against that row's `accepts`.
// So the table that states who may call a route, and what it costs, is also what enforces the first
// half of it; ops check the rest (owner, member, admin) against the Domain's own rows.
import type { OpenedClaims, Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Accepts, Route } from "@githost/lib/route-table";

/** The route a request matched, and its path parameters by name (percent-decoded). */
interface Matched {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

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

/**
 * A parameter segment written `:name(\d+)` matches digits only, so a literal beside it
 * (`/issues/versions` beside `/issues/:number(\d+)`) can never fall into it, whatever the method.
 */
const DIGITS = "(\\d+)";

/** The path's parameters if `pattern` matches it, else undefined. A literal beats a parameter. */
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
    if (w.endsWith(DIGITS) && w.startsWith(":")) {
      if (!/^\d+$/.test(g)) return undefined;
      params[w.slice(1, -DIGITS.length)] = g;
    } else if (w.startsWith(":")) params[w.slice(1)] = g;
    else if (w !== g) return undefined;
  }
  return params;
}

function literals(pattern: string): number {
  return segments(pattern).filter((s) => !s.startsWith(":")).length;
}

/**
 * The row serving `method` on `path`: 404 when no row has the path, 405 when rows have it but not
 * the method. Where a literal and a parameter both match (`/reach/teams` and a hypothetical
 * `/reach/:x`), the row with more literal segments wins.
 */
function matchRoute(
  routes: readonly Route[],
  method: string,
  path: string,
): Matched {
  let best: Matched | undefined;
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

function accepted(a: Accepts, opened: OpenedClaims | undefined): boolean {
  switch (a.kind) {
    case "anonymous":
      return true;
    case "principal":
      return (
        opened !== undefined &&
        (opened.claims.kind === "user" ||
          opened.claims.kind === "agent" ||
          opened.claims.kind === "connector")
      );
    case "runner":
      return opened !== undefined && opened.claims.kind === "runner";
    case "job":
      return (
        opened !== undefined &&
        opened.iss === "repo" &&
        opened.claims.kind === "job"
      );
    case "report":
      return (
        opened !== undefined &&
        opened.iss === "engine" &&
        opened.claims.kind === "report"
      );
    case "service":
      return (
        opened !== undefined &&
        opened.claims.kind === "service" &&
        a.iss.includes(opened.iss) &&
        opened.claims.purpose === a.purpose
      );
    // A raw credential is auth's alone, and no repo route takes a pack grant yet: neither is ever
    // accepted here.
    case "raw":
    case "packs":
      return false;
  }
}

/** 401 unless the claims are one the route accepts. */
function requireAccepted(route: Route, opened: OpenedClaims | undefined): void {
  if (route.accepts.some((a) => accepted(a, opened))) return;
  // A CI job's token is a good credential that this route isn't for: 403, so its client isn't sent
  // for another (a workflow's GITHUB_TOKEN, as GitHub words it).
  if (opened?.claims.kind === "job")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Resource not accessible by integration",
    });
  // No credential at all is GitHub's "Requires authentication"; one this route doesn't take, said so.
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message:
      opened === undefined
        ? "Requires authentication"
        : "This route takes other claims",
  });
}

/** Whether the claims are a service's (so a route open to both answers the service's way). */
/**
 * The agent a call acts for, if any: its own seal bare, or a front's service claim on its seal. The
 * Domain reads its grant version at its home and refuses an older seal (lib's checkGrantVersion).
 */
function actingAgent(opened: OpenedClaims | undefined): Principal | undefined {
  const c = opened?.claims;
  const sealed =
    c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
  return sealed?.kind === "agent" ? sealed : undefined;
}

function isService(opened: OpenedClaims | undefined): boolean {
  return opened !== undefined && opened.claims.kind === "service";
}

export type { Matched };
export { actingAgent, isService, matchPath, matchRoute, requireAccepted };
