// The git aspect's service routes (RepoService, no Domain entered until the name resolves): what git
// calls with S(git, fetch|push). RepoService checks the claim, resolves `owner/name` in D1's
// directory, and forwards to the repository's RepoDomain with the same claim, which decides.
//
// - `POST /git/refs`: 2 subrequests (D1, RepoDomain).
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { Env } from "../cloudflare.ts";
import type { Refused, RepoName } from "../packs/packs.ts";
import { GIT_FETCH, GIT_PUSH } from "./git.ts";
import { parseRefsRequest } from "./git-messages.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `/git/…` in repo's service scope. */
async function routeGitService(routing: Routing<Env>): Promise<Response> {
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
      return await postRefs(routing);
    default:
      return notFound();
  }
}

/** `POST /git/refs`: the advertisement, from the repository's RepoDomain. */
async function postRefs(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  const authorization = request.headers.get("Authorization") ?? "";
  const body: unknown = await readJson(request);
  const req = parseRefsRequest(body);
  const anonymous = await gitClaim(
    env,
    request,
    req.service === "receive-pack",
  );
  const repoId = await resolve(env, req.repo);
  if (repoId === undefined) return refused(missing(anonymous));
  return await env.RepoDomain.getByName("r" + String(repoId)).fetch(
    "https://repo/git/refs",
    {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    },
  );
}

/**
 * git's service claim, for a push or a fetch, checked before the name is looked up: anything else
 * is refused (an HttpError: only git calls these routes). True when it acts for no one.
 */
async function gitClaim(
  env: Env,
  request: Request,
  push: boolean,
): Promise<boolean> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  const claims = requireService(opened, push ? GIT_PUSH : GIT_FETCH);
  return claims.acting.kind === "anonymous";
}

/** The repository's id, if `name` names a ready one (redirects followed): 1 subrequest. */
async function resolve(env: Env, name: RepoName): Promise<number | undefined> {
  return (await repoByName(reads(env.directory), name.owner, name.name))?.id;
}

/** A missing repository: a signed-out caller is asked for credentials, as for a private one. */
function missing(anonymous: boolean): Refused {
  return anonymous
    ? { refused: "auth", message: "authentication required" }
    : { refused: "not-found", message: "repository not found" };
}

function refused(r: Refused): Response {
  return new Response(JSON.stringify(r), {
    headers: { "Content-Type": "application/json" },
  });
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

export { routeGitService };
