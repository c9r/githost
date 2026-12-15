// The provenance aspect's HTTP surface: can() once at the edge, then one transaction of local SQL.
// A refusal is an answer (provenance.ts), sent 200, so the front shapes it with its commits.
import * as ActsSql from "../acts/acts-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as RecordEvent from "../events/record.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as ProvenanceActor from "./provenance-actor.ts";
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
  const { context } = access;
  const now = Date.now();
  const actor: Repo.Actor | null =
    allowed.subject.accountId === null
      ? null
      : {
          accountId: allowed.subject.accountId,
          ownerId: allowed.subject.ownerId,
        };
  const result = context.storage.transactionSync(() => {
    const r = ProvenanceSql.attachSessions(
      context.sql,
      {
        id: allowed.subject.accountId,
        admin: allowed.role === "admin",
      },
      req.commits,
      req.session,
    );
    // Open pulls whose head is one of the commits keep the session (the gateway's attach): the
    // first page here, the rest queued, so every one gets it however many there are.
    if (r.ok && actor !== null)
      ProvenanceActor.pullSessionsPage(context.sql, context.entity.repoId, {
        oids: r.commits,
        session: r.session,
        agentId: actor.accountId,
        at: now,
        after: 0,
      });
    // The gateway's `provenance` event: who attached which session to which commits.
    if (r.ok)
      RecordEvent.event(
        context,
        {
          type: "provenance.session_attached",
          actor,
          subject: { kind: "commit", id: r.commits[0] ?? "" },
          payload: { session: r.session, commits: [...r.commits] },
        },
        now,
        { act: ActsSql.put(context.sql, allowed.act) },
      );
    return r;
  });
  return json(result, 200);
}

export { routeProvenance };
