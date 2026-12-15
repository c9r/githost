// The provenance aspect's HTTP surface: can() once at the edge, then one transaction of local SQL.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as ProvenanceSql from "./provenance-sql.ts";
import { PROVENANCE_ROUTES } from "./provenance-routes.ts";
import { sessionError, validateSession } from "./session.ts";

/** The most commits one attach names (the gateway's MAX_ATTACH). */
const MAX_ATTACH = 100;
const SHA = /^[0-9a-f]{40}$/;

function invalid(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** `{commits, session}`: the distinct full shas, lowercased, and the session normalized. */
function parseAttach(body: unknown): {
  readonly commits: string[];
  readonly session: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw invalid("the body must be an object");
  const commits: unknown = Reflect.get(body, "commits");
  const session: unknown = Reflect.get(body, "session");
  if (
    !Array.isArray(commits) ||
    commits.length === 0 ||
    !commits.every(
      (c): c is string => typeof c === "string" && SHA.test(c.toLowerCase()),
    )
  )
    throw invalid("commits must be a non-empty list of full commit SHAs");
  if (commits.length > MAX_ATTACH)
    throw invalid(`at most ${String(MAX_ATTACH)} commits per request`);
  if (typeof session !== "string") throw invalid("session must be a URL");
  const v = validateSession(session);
  if (!v.ok) throw invalid(sessionError(v.reason));
  return {
    commits: [...new Set(commits.map((c) => c.toLowerCase()))],
    session: v.href,
  };
}

async function routeProvenance(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(PROVENANCE_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const allowed = await can(access, "contents:write");
  const req = parseAttach(await readBody(request));
  const result = access.context.storage.transactionSync(() =>
    ProvenanceSql.attachSessions(
      access.context.sql,
      {
        id: allowed.subject.accountId,
        admin: allowed.role === "admin",
      },
      req.commits,
      req.session,
    ),
  );
  if (!result.ok)
    return json(
      { type: result.type, message: result.message, commits: result.commits },
      result.status,
    );
  return json(
    { session: req.session, via: "api", commits: result.commits },
    201,
  );
}

export { routeProvenance };
