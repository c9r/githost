// The git aspect's routes in RepoDomain, under `/git/` (ASPECT_ROUTES): what RepoService forwards
// for git, with git's service claim. A refusal is an answer (packs.ts's Refused), sent 200.
//
// - `POST /git/refs` (RefsRequest → RefsResult | Refused): S(git, fetch) for upload-pack, S(git,
//   push) for receive-pack, whose advertisement needs write. ≤ 1 subrequest (can()'s reach).
// - `POST /git/fetch` (FetchHead → FetchPlan): S(git, fetch) and read; the plan and its pack grant
//   (git-fetch.ts). ≤ 1 subrequest (can()'s reach).
import { requireService, type OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import type {
  FetchHead,
  RefsRequest,
  RefsResult,
  Refused,
} from "../packs/packs.ts";
import { can, subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import {
  type FetchPlan,
  GIT_FETCH,
  GIT_PUSH,
  RECEIVE_CAPABILITIES,
  refusalOf,
} from "./git.ts";
import { planFetch } from "./git-fetch.ts";
import * as GitSql from "./git-sql.ts";
import { parseFetchHead, parseRefsRequest } from "./git-messages.ts";

const json = (body: RefsResult | FetchPlan): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routeGit(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  if (!isPathEnd(rest)) return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  switch (segment) {
    case "refs":
      return json(
        await refs(access, parseRefsRequest(await readJson(routing.request))),
      );
    case "fetch":
      return json(
        await fetchPlan(
          access,
          parseFetchHead(await readJson(routing.request)),
        ),
      );
    default:
      return notFound();
  }
}

/** A fetch's plan: read is required, and the grant names whom it serves. */
async function fetchPlan(
  access: Repo.ContextAccess,
  head: FetchHead,
): Promise<FetchPlan> {
  try {
    requireService(opened(access), GIT_FETCH);
    await can(access, "contents:read");
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  return await planFetch(access.context, head, subjectOf(access).accountId);
}

/** The advertisement: the refs a client sees, HEAD, and what repo adds to git's capabilities. */
async function refs(
  access: Repo.ContextAccess,
  req: RefsRequest,
): Promise<RefsResult | Refused> {
  const push = req.service === "receive-pack";
  try {
    requireService(opened(access), push ? GIT_PUSH : GIT_FETCH);
    await can(access, push ? "contents:write" : "contents:read");
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  const { sql, entity } = access.context;
  const target = "refs/heads/" + entity.defaultBranch;
  return {
    head: { target, oid: RefsSql.select(sql, target)?.oid ?? null },
    refs: GitSql.selectAdvertised(sql, req.refPrefixes, req.peel),
    capabilities: push ? [...RECEIVE_CAPABILITIES] : [],
  };
}

function opened(access: Repo.ContextAccess): OpenedClaims | undefined {
  return access.iss === undefined || access.claims === undefined
    ? undefined
    : { iss: access.iss, claims: access.claims };
}

/** Whether git's claim acts for no one: a signed-out clone. */
function anonymous(access: Repo.ContextAccess): boolean {
  const c = access.claims;
  return c?.kind === "service" && c.acting.kind === "anonymous";
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export { routeGit };
