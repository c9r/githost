// RepoService's `/imports/:owner/:name/…`: api's imports (S(api, imports) on the caller's seal),
// carried to the repository's RepoDomain, R2 and the engine. Bytes go to R2 from here, never
// through the Domain (system-design.md).
//
// - `POST …` {size} → ImportStarted: the directory, RepoDomain /imports/start. 2 subrequests.
// - `GET …/:id/parts/:n` → PartUrl: the directory, RepoDomain /imports/:id/url. 2.
// - `PUT …/:id/parts/:n` (the part, with its Content-Length) → {partNumber, etag}: the directory,
//   RepoDomain /imports/:id/part, R2's uploadPart. 3.
// - `POST …/:id/complete` {parts, updates?} → {results}: the directory, RepoDomain finish, the
//   engine's import, RepoDomain commit, and the uploaded object deleted. 5.
import type { R2UploadedPart } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { nextPathSegment, isPathEnd, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { ImportResult as EngineImport } from "@githost/engine/contract";
import type { Env } from "../cloudflare.ts";
import { isRecord } from "../git/git-messages.ts";
import { outcomeOf } from "../git/git-service.ts";
import { storageKey } from "../git/git-fetch.ts";
import { RECEIVE_HEADER } from "../git/git-receive.ts";
import type { EnginePort } from "../packs/engine-port.ts";
import { parseAsked, parseParts } from "./imports-http.ts";
import {
  API_IMPORTS,
  IMPORT_ID,
  importKey,
  MAX_PARTS,
  PART,
  type ImportFinished,
  type ImportResult,
  type PartTarget,
} from "./imports.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

async function routeImportsService(
  routing: Routing<Env>,
  engine: EnginePort,
): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireService(
    await getAuthClaims(request, { keys, self: "repo" }),
    API_IMPORTS,
  );
  const [owner = "", afterOwner] = nextPathSegment(routing.path);
  const [name = "", rest] = nextPathSegment(afterOwner);
  const [id = "", afterId] = nextPathSegment(rest);
  const [what, afterWhat] = nextPathSegment(afterId);
  const [n = "", end] = nextPathSegment(afterWhat);
  if (owner === "" || name === "") return notFound();
  const repoId = (await repoByName(reads(env.directory), owner, name))?.id;
  if (repoId === undefined) return notFound();
  const repo = env.RepoDomain.getByName(storageKey(repoId));
  const call = async <T>(
    path: string,
    body: unknown,
    receive?: string,
  ): Promise<T> => {
    const res = await repo.fetch("https://repo/imports/" + path, {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
        // The commit names its receive, so it may present the finish's claim after it expires
        // (the engine's import of a large upload outlasts a seal, as a long push does).
        ...(receive === undefined ? {} : { [RECEIVE_HEADER]: receive }),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return await res.json<T>();
  };

  if (isPathEnd(rest)) {
    if (request.method !== "POST") return notFound();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    const size = isRecord(body) ? body.size : undefined;
    if (typeof size !== "number")
      return invalid(422, "size: the upload's bytes, as a number");
    return json(await call("start", { size }), 201);
  }
  if (!IMPORT_ID.test(id)) return notFound();
  if (what === "parts" && n !== "" && isPathEnd(end)) {
    const part = Number(n);
    if (!Number.isInteger(part) || part < 1 || part > MAX_PARTS)
      return invalid(400, `part number must be 1..${String(MAX_PARTS)}`);
    if (request.method === "GET")
      return json(await call(`${id}/url`, { n: part }));
    if (request.method === "PUT") return await putPart(routing, id, part, call);
    return notFound();
  }
  if (what === "complete" && isPathEnd(afterWhat) && request.method === "POST")
    return await complete(routing, id, engine, call);
  return notFound();
}

/** A part carried to R2: its length declared, exactly what the import's size makes it, and piped whole. */
async function putPart(
  routing: Routing<Env>,
  id: string,
  part: number,
  call: <T>(path: string, body: unknown) => Promise<T>,
): Promise<Response> {
  const { env, request } = routing;
  const length = request.headers.get("Content-Length") ?? "";
  const bytes = /^\d{1,11}$/.test(length) ? Number(length) : NaN;
  const body = request.body;
  if (body === null || !(bytes > 0 && bytes <= PART))
    return invalid(
      411,
      `a part of 1..${String(PART)} bytes with a Content-Length is required`,
    );
  const target = await call<PartTarget>(`${id}/part`, { n: part });
  if (bytes !== target.bytes)
    return invalid(
      400,
      `part ${String(part)} of this import is ${String(target.bytes)} bytes`,
    );
  const { readable, writable } = new FixedLengthStream(bytes);
  const piped = body.pipeTo(writable).then(
    () => true,
    () => false,
  );
  let uploaded: R2UploadedPart;
  try {
    uploaded = await env.packs
      .resumeMultipartUpload(target.key, target.uploadId)
      .uploadPart(part, readable);
  } catch (error) {
    // A body shorter than its Content-Length errors the stream R2 reads: the client's, not ours.
    if (!(await piped))
      return invalid(400, "the part was shorter than declared");
    throw error;
  }
  if (!(await piped)) return invalid(400, "the part was shorter than declared");
  return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
}

/** The import completed, checked by the engine and applied: 200 all applied, 409 any refused, 422 rejected. */
async function complete(
  routing: Routing<Env>,
  id: string,
  engine: EnginePort,
  call: <T>(path: string, body: unknown, receive?: string) => Promise<T>,
): Promise<Response> {
  const { env, request } = routing;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalid(400, "JSON body required");
  }
  const fields = isRecord(body) ? body : {};
  // S3 answers a part with its ETag quoted; R2 completes it unquoted.
  const parts: R2UploadedPart[] = parseParts(fields.parts).map((p) => ({
    partNumber: p.partNumber,
    etag: p.etag.replace(/^"(.*)"$/, "$1"),
  }));
  const asked =
    fields.updates === undefined
      ? null
      : parseAsked(
          Array.isArray(fields.updates)
            ? fields.updates.map((u: unknown) =>
                isRecord(u) && u.old === undefined ? { ...u, old: null } : u,
              )
            : fields.updates,
        );
  const finished = await call<ImportFinished>(`${id}/finish`, {
    parts,
    tips: (asked ?? []).map((u) => u.new),
    asked,
  });
  // The object stays until a commit applies it: a refusal, a rejection or a failure leaves it for
  // another complete (imports-ops.ts finish) until the import expires.
  const answer: EngineImport = await engine.domain.importPack(
    { EngineDomain: env.EngineDomain },
    finished.engine,
  );
  const committed = await call<{
    results: ImportResult[];
    unpack: string;
    done: boolean;
  }>(
    `${id}/commit`,
    {
      receive: finished.receive,
      // The olds finish resolved and the engine checked: what each ref applies against.
      asked:
        finished.engine.updates?.map(([ref, old, to]) => ({
          ref,
          old,
          new: to,
        })) ?? null,
      current: finished.engine.current,
      refs: answer.refs,
      outcome: outcomeOf({ kind: "received", ...answer }),
    },
    finished.receive,
  );
  if (committed.done)
    await env.packs.delete(importKey(finished.engine.object)).catch(() => {});
  if (committed.unpack !== "ok")
    return json({ error: `import rejected: ${committed.unpack}` }, 422);
  return json(
    { results: committed.results },
    committed.results.every((r) => r.error === null) ? 200 : 409,
  );
}

export { routeImportsService };
