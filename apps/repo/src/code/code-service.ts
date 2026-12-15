// The code aspect's service route (RepoService, no Domain entered until the name resolves):
// `POST /code/:action`, what web, api and mcp call with S(web|api|mcp, code), and auth with
// S(auth, session) on an agent's seal for its session's files (code.ts requireCodeRead). RepoService
// checks the claim, resolves `owner/name` in D1's directory, and forwards to the repository's RepoDomain
// with the same claim, which decides and answers.
//
// - A JSON action: 2 subrequests (D1, RepoDomain, which calls the engine itself). Its answer is
//   RepoDomain's, unchanged.
// - A streamed action (blob, archive): 3 (D1, RepoDomain's plan, EngineDomain). The bytes are piped
//   from the engine into the answer, never through a Domain (an archive's EngineDomain builds into
//   R2 and reads back itself); the answer's headers say what they are
//   (`x-githost-oid`, `x-githost-size`, `x-githost-ref`), and a refusal or failure is JSON without
//   them.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import type { EnginePort } from "../packs/engine-port.ts";
import type { CodeFailed, Refused, RepoName } from "../packs/packs.ts";
import {
  type StreamPlanned,
  isReadAction,
  isStreamAction,
  requireCodeRead,
} from "./code.ts";
import { parseCodeBody } from "./code-messages.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `/code/:action` in repo's service scope. */
async function routeCodeService(
  routing: Routing<Env>,
  engine: EnginePort,
): Promise<Response> {
  const { env, request } = routing;
  const [action = "", rest] = nextPathSegment(routing.path);
  if (!isPathEnd(rest)) return notFound();
  if (!isReadAction(action) && !isStreamAction(action)) return notFound();
  if (request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const anonymous = await surfaceClaim(env, request, action);
  const raw = await readJson(request);
  const body = parseCodeBody(raw);
  const repoId = await resolve(env, body.repo);
  if (repoId === undefined) return json(missing(anonymous));
  const res = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/code/" + action,
    {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (!isStreamAction(action)) return res;
  const planned = await res.json<StreamPlanned>();
  if (!("ok" in planned) || !planned.ok) return json(planned);
  const out = await engine.domain.code(
    { EngineDomain: env.EngineDomain },
    planned.plan,
  );
  if (out.kind === "json") return json(engineFailure(out.status, out.value));
  const headers = new Headers({
    "Content-Type": out.type,
    "x-githost-oid": out.oid,
  });
  if (out.size !== null) headers.set("x-githost-size", String(out.size));
  if (planned.ref !== null) headers.set("x-githost-ref", planned.ref);
  return new Response(out.body, { status: out.status, headers });
}

/**
 * The engine's JSON where bytes were asked for: its refusal (a 4xx, `{error}`: "file not found"),
 * passed on; anything else is the engine's fault, 502.
 */
function engineFailure(status: number, value: unknown): CodeFailed {
  const error =
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "string"
      ? value.error
      : "engine error";
  if (status >= 400 && status < 500)
    return { ok: false, status, value: { error } };
  throw new HttpError({
    status: 502,
    type: "engine",
    message: "engine: " + error,
  });
}

/**
 * A code read's claim for `action`, checked before the name is looked up: anything else is refused
 * (an HttpError: only the surfaces, and auth for a session's files, call this route). True when it
 * acts for no one.
 */
async function surfaceClaim(
  env: Env,
  request: Request,
  action: string,
): Promise<boolean> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  const claims = requireCodeRead(opened, action);
  return claims.acting.kind === "anonymous";
}

/** The repository's id, if `name` names a ready one (redirects followed): 1 subrequest. */
async function resolve(env: Env, name: RepoName): Promise<number | undefined> {
  return (await repoByName(reads(env.directory), name.owner, name.name))?.id;
}

/** A missing repository, answered as a private one is to whoever asks. */
function missing(anonymous: boolean): Refused {
  return anonymous
    ? { refused: "auth", message: "authentication required" }
    : { refused: "not-found", message: "repository not found" };
}

function json(body: StreamPlanned | CodeFailed | Refused): Response {
  return new Response(JSON.stringify(body), {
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

export { routeCodeService };
