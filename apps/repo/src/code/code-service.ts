// The code aspect's service route (RepoService, no Domain entered until the name resolves):
// `POST /code/:action`, what web, api and mcp call with S(web|api|mcp, code). RepoService checks
// the claim, resolves `owner/name` in D1's directory, and forwards to the repository's RepoDomain
// with the same claim, which decides and answers.
//
// - A JSON action: 2 subrequests (D1, RepoDomain, which calls the engine itself), and 1 more (D1)
//   for a compare whose head is in another repository. Its answer is RepoDomain's, unchanged.
// - A streamed action (blob, archive, a pull's rawdiff): ≤ 5 (D1, RepoDomain's plan, then for a blob the cache's get;
//   on a miss EngineDomain, and the cache's put for a blob of at most 1 MiB). The bytes are piped
//   from the engine into the answer, never through a Domain (an archive's EngineDomain builds into
//   R2 and reads back itself); the answer's headers say what they are
//   (`x-githost-oid`, `x-githost-size`, `x-githost-ref`), and a refusal or failure is JSON without
//   them.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import { whileStopped } from "../while-stopped.ts";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import type { EnginePort } from "../packs/engine-port.ts";
import type { CodeFailed, Refused, RepoName } from "../packs/packs.ts";
import {
  CODE_READ,
  type StreamPlanned,
  isReadAction,
  isStreamAction,
} from "./code.ts";
import {
  MAX_VALUE,
  blobKeyOf,
  getBlob,
  putBlob,
  type BlobFacts,
} from "./code-cache.ts";
import { parseCodeBody } from "./code-messages.ts";
import { absent, namedAbsent } from "./code-missing.ts";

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
  const anonymous = await surfaceClaim(env, request);
  const raw = await readJson(request);
  const body = parseCodeBody(raw);
  // A head's name that finds nothing goes on as null: RepoDomain says so, to whoever reads the base.
  const [repoId, headRepoId] = await Promise.all([
    resolve(env, body.repo),
    body.headRepo === undefined
      ? undefined
      : resolve(env, body.headRepo).then((id) => id ?? null),
  ]);
  if (repoId === undefined) return json(missing(anonymous));
  const res = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/code/" + action,
    {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...body, headRepoId }),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (!isStreamAction(action)) return res;
  const planned = await res.json<StreamPlanned>();
  if (!("ok" in planned) || !planned.ok) return json(planned);
  const key =
    planned.cache === null
      ? null
      : await blobKeyOf(planned.cache, planned.plan.params);
  const kept = key === null ? null : await getBlob(env.reads, key);
  if (kept !== null)
    return bytesAnswer(
      kept.bytes,
      kept.facts,
      kept.facts.size ?? kept.bytes.byteLength,
      planned.ref,
    );
  const out = await engine.domain.code(
    { EngineDomain: env.EngineDomain },
    planned.plan,
  );
  if (out.kind === "json")
    return json(engineFailure(out.status, out.value, body.params));
  const facts = {
    status: out.status,
    type: out.type,
    oid: out.oid,
    size: out.size,
  };
  // A small blob is read whole and kept; a larger one (or one of unknown size) streams through.
  if (key !== null && out.size !== null && out.size <= MAX_VALUE) {
    const bytes = await new Response(out.body).arrayBuffer();
    if (out.status === 200) await putBlob(env.reads, key, bytes, facts);
    return bytesAnswer(bytes, facts, out.size, planned.ref);
  }
  return bytesAnswer(out.body, facts, out.size, planned.ref);
}

/** A stream's answer: its bytes, and its headers saying what they are. */
function bytesAnswer(
  body: BodyInit | null,
  facts: BlobFacts,
  size: number | null,
  ref: string | null,
): Response {
  const headers = new Headers({
    "Content-Type": facts.type,
    "x-githost-oid": facts.oid,
  });
  if (size !== null) headers.set("x-githost-size", String(size));
  if (ref !== null) headers.set("x-githost-ref", ref);
  return new Response(body, { status: facts.status, headers });
}

/**
 * The engine's JSON where bytes were asked for: its refusal (a 4xx, `{error, …}`: "file not
 * found", or a pull's text past its caps with the counts it saw), passed on whole; an object the
 * caller's params named that isn't here, 404; anything else is the engine's fault, 502.
 */
function engineFailure(
  status: number,
  value: unknown,
  params: Readonly<Record<string, unknown>>,
): CodeFailed {
  const error =
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "string"
      ? value.error
      : "engine error";
  if (status >= 400 && status < 500)
    return {
      ok: false,
      status,
      value: {
        ...(typeof value === "object" && value !== null ? value : {}),
        error,
      },
    };
  const id = namedAbsent(error, params);
  if (id !== undefined)
    return { ok: false, status: 404, value: { message: absent(id) } };
  throw new HttpError({
    status: 502,
    type: "engine",
    message: "engine: " + error,
  });
}

/**
 * A surface's code claim, checked before the name is looked up: anything else is refused (an
 * HttpError: only the surfaces call this route). True when it acts for no one.
 */
async function surfaceClaim(env: Env, request: Request): Promise<boolean> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, {
    keys,
    self: "repo",
    whileStopped,
  });
  const claims = requireService(opened, CODE_READ);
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
