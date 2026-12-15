// The git aspect's service routes (RepoService, no Domain entered until the name resolves): what git
// calls with S(git, fetch|push). RepoService checks the claim, resolves `owner/name` in D1's
// directory, and forwards to the repository's RepoDomain with the same claim, which decides.
//
// - `POST /git/refs`: 2 subrequests (D1, RepoDomain).
// - `POST /git/fetch`: at most 4 (D1, RepoDomain's plan, then EngineService concat; or EngineDomain
//   upload-pack and EngineService tmp, for the pack the engine stored). The pack never passes
//   through a Domain: RepoService pipes the engine's stream into its answer.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { ReadableStream } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { EnginePort } from "../packs/engine-port.ts";
import { readFrame } from "../packs/frame.ts";
import type { FetchLine, Refused, RepoName } from "../packs/packs.ts";
import { type FetchPlan, GIT_FETCH, GIT_PUSH } from "./git.ts";
import { storageKey } from "./git-fetch.ts";
import { parseFetchHead, parseRefsRequest } from "./git-messages.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `/git/…` in repo's service scope. */
async function routeGitService(
  routing: Routing<Env>,
  engine: EnginePort,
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
      return await postRefs(routing);
    case "fetch":
      return await postFetch(routing, engine);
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
  return await env.RepoDomain.getByName(storageKey(repoId)).fetch(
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
 * `POST /git/fetch`: the repository's RepoDomain plans it and grants the engine; this carries it
 * out, the head lines then the pack, piped. A refusal is the answer's one line.
 */
async function postFetch(
  routing: Routing<Env>,
  engine: EnginePort,
): Promise<Response> {
  const { env, request } = routing;
  const anonymous = await gitClaim(env, request, false);
  const { head: raw, rest } = await readFrame(request.body);
  const head = parseFetchHead(raw);
  const repoId = await resolve(env, head.repo);
  if (repoId === undefined) return answer([line(missing(anonymous))]);
  const planned = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/git/fetch",
    {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(head),
    },
  );
  if (!planned.ok) throw await fromHttpErrorResponse(planned);
  const plan = await planned.json<FetchPlan>();
  if ("refused" in plan || "error" in plan) return answer([line(plan)]);
  const service = { EngineService: env.EngineService };
  if ("stream" in plan) {
    const negotiated = line({ stream: plan.stream });
    if (plan.concat === null) return answer([negotiated]);
    const pack = await engine.service.concat(service, plan.concat);
    return answer([negotiated, line({ pack: true }), pack]);
  }
  // The keys the engine says it forgot stay on the forget list until a write's transaction drops
  // them (a fetch records nothing): the next grant names them again, which the engine takes as done.
  const built = await engine.domain.uploadPack(
    { EngineDomain: env.EngineDomain },
    plan.engine,
    rest,
  );
  if (built.kind === "whole")
    return answer([
      line({ engine: { bytes: 0, sideband: 0 } }),
      line({ pack: true }),
      built.body,
    ]);
  const pack = await engine.service.tmp(service, {
    grant: plan.engine.grant,
    scope: plan.engine.scope,
    key: built.key,
  });
  return answer([
    line({
      engine: { bytes: built.lines.byteLength, sideband: built.sideband },
    }),
    built.lines,
    line({ pack: true }),
    pack,
  ]);
}

const encoder = new TextEncoder();

function line(l: FetchLine): Uint8Array {
  return encoder.encode(JSON.stringify(l) + "\n");
}

/**
 * An NDJSON answer and the bytes after it, in order: each stream is piped natively. A stream that
 * fails mid-way fails the answer, which git sees end short (as the client does).
 */
function answer(
  parts: readonly (Uint8Array | ReadableStream<Uint8Array>)[],
): Response {
  const { readable, writable } = new IdentityTransformStream();
  const piped = async (): Promise<void> => {
    for (const part of parts) {
      if (part instanceof Uint8Array) {
        const writer = writable.getWriter();
        await writer.write(part);
        writer.releaseLock();
      } else await part.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  piped().catch(async (error: unknown) => {
    await writable.abort(error).catch(() => undefined);
  });
  return new Response(readable, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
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
