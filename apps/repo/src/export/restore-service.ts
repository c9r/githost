// RepoService's `/restore/:owner/:name/…`: api's restore routes (S(api, export) on the caller's
// seal), carried to the repository's RepoDomain and R2. Objects go to R2 from here, never through
// the Domain (system-design.md); the Domain answers who may, where each goes, and what's staged.
//
// - `POST …` {manifest}, at most 4 MiB (B-6) → 201 {id}: the directory, RepoDomain. 2 subrequests.
// - `POST …/publish` → {visibility}: the directory, RepoDomain. 2.
// - `DELETE …/:id`, `POST …/:id/commit` → the directory, RepoDomain (the commit's one Tenant call is
//   the Domain's). 2.
// - `POST …/:id/tables/:table` {columns, rows}, at most 2 × PAGE_BYTES (B-7) → {staged}: 2.
// - `POST …/:id/keys/:part` {rows}, at most 2 × PAGE_BYTES → {restored, skipped, dropped}: the directory,
//   RepoDomain (its directory read and the keys object are the Domain's, export-keys.ts). 2.
// - `PUT …/:id/object?path=`, at most PART with a Content-Length (B-8) → {path, size}: the directory,
//   RepoDomain (its key), R2's put, RepoDomain (its size). 4.
// - `POST …/:id/uploads?path=` → 201 {upload, partSize}: the directory, RepoDomain. 2.
// - `PUT …/:id/uploads/:upload/parts/:n` (B-9) → {partNumber, etag}: the directory, RepoDomain (the
//   upload, 404 when this restore didn't start it), R2's uploadPart. 3.
// - `POST …/:id/uploads/:upload/complete` {parts} (B-10) → {path, size}: the directory, RepoDomain. 2.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { EXPORT_ID } from "./export-http.ts";
import {
  PAGE_BYTES,
  requireExportClaims,
  requireRestoreClaims,
} from "./export.ts";
import { PART } from "./restore-ops.ts";

/** The most a manifest may be (B-6). */
const MANIFEST_BYTES = 4 << 20;
/** The most a part's number may be (R2's and S3's). */
const MAX_PARTS = 10_000;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const refuse = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A failed R2 call as an Error, to throw once the body's own failure is ruled out. */
const failure = (e: unknown): Error =>
  e instanceof Error ? e : new Error(String(e));

/** A declared Content-Length, or NaN. */
function lengthOf(request: Request): number {
  const raw = request.headers.get("Content-Length") ?? "";
  return /^\d{1,12}$/.test(raw) ? Number(raw) : NaN;
}

/** The body, if it's at most `limit` bytes: read whole, so a missing length can't slip past. */
async function bounded(
  request: Request,
  limit: number,
  what: string,
): Promise<string> {
  const declared = lengthOf(request);
  if (declared > limit)
    return refuse(413, `${what} is at most ${String(limit)} bytes`);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > limit)
    return refuse(413, `${what} is at most ${String(limit)} bytes`);
  return text;
}

async function routeRestoreService(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const claims = await getAuthClaims(request, { keys, self: "repo" });
  const [owner = "", afterOwner] = nextPathSegment(routing.path);
  const [name = "", rest] = nextPathSegment(afterOwner);
  // Who's asking first. Making a restored repository public is its administrator's; every other
  // route here writes a backup in, which only the instance's own restore does.
  const [first, afterFirst] = nextPathSegment(rest);
  if (first === "publish" && isPathEnd(afterFirst)) requireExportClaims(claims);
  else requireRestoreClaims(claims);
  if (owner === "" || name === "") return notFound();
  const repoId = (await repoByName(reads(env.directory), owner, name))?.id;
  if (repoId === undefined) return notFound();
  const repo = env.RepoDomain.getByName(storageKey(repoId));
  const method = request.method;
  /** The Domain's answer to `path` under /restore, its error passed on as it is. */
  const call = async (
    m: string,
    path: string,
    body?: string,
  ): Promise<Response> => {
    const res = await repo.fetch("https://repo/export-restore" + path, {
      method: m,
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    });
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return res;
  };
  const answer = async <T>(res: Response): Promise<T> => await res.json<T>();

  if (isPathEnd(rest)) {
    if (method !== "POST") return notFound();
    return await call(
      "POST",
      "",
      await bounded(request, MANIFEST_BYTES, "a manifest"),
    );
  }
  const [id = "", afterId] = nextPathSegment(rest);
  if (id === "publish" && isPathEnd(afterId) && method === "POST")
    return await call("POST", "/publish");
  if (!EXPORT_ID.test(id)) return notFound();
  if (isPathEnd(afterId))
    return method === "DELETE" ? await call("DELETE", "/" + id) : notFound();
  const [what, afterWhat] = nextPathSegment(afterId);
  const [arg = "", afterArg] = nextPathSegment(afterWhat);
  const path = new URL(request.url).searchParams.get("path") ?? "";
  const pathBody = JSON.stringify({ path });

  if (what === "commit" && isPathEnd(afterWhat) && method === "POST")
    return await call("POST", `/${id}/commit`);
  if (
    what === "tables" &&
    arg !== "" &&
    isPathEnd(afterArg) &&
    method === "POST"
  )
    return await call(
      "POST",
      `/${id}/tables/${encodeURIComponent(arg)}`,
      await bounded(request, 2 * PAGE_BYTES, "a page"),
    );
  if (what === "keys" && arg !== "" && isPathEnd(afterArg) && method === "POST")
    return await call(
      "POST",
      `/${id}/keys/${encodeURIComponent(arg)}`,
      await bounded(request, 2 * PAGE_BYTES, "a page of keys"),
    );
  if (what === "object" && isPathEnd(afterWhat) && method === "PUT") {
    const bytes = lengthOf(request);
    const body = request.body;
    if (body === null || !(bytes >= 0 && bytes <= PART))
      return refuse(
        413,
        `an object sent whole is at most ${String(PART)} bytes, with a Content-Length; send a larger one in parts`,
      );
    const { key } = await answer<{ key: string }>(
      await call("POST", `/${id}/key`, pathBody),
    );
    const { readable, writable } = new FixedLengthStream(bytes);
    const piped = body.pipeTo(writable).then(
      () => true,
      () => false,
    );
    const stored = await env.packs.put(key, readable).catch(failure);
    // A body shorter than its Content-Length errors the stream R2 reads: the client's, not ours.
    if (!(await piped))
      return refuse(400, "the object was shorter than declared");
    if (stored instanceof Error) throw stored;
    if (stored === null) throw new Error("R2 stored nothing for " + key);
    await call(
      "POST",
      `/${id}/stored`,
      JSON.stringify({ path, size: stored.size }),
    );
    return json({ path, size: stored.size });
  }
  if (what === "uploads") {
    if (isPathEnd(afterWhat) && method === "POST")
      return await call("POST", `/${id}/uploads`, pathBody);
    if (!EXPORT_ID.test(arg)) return notFound();
    const [sub, afterSub] = nextPathSegment(afterArg);
    const [n = "", end] = nextPathSegment(afterSub);
    if (sub === "parts" && n !== "" && isPathEnd(end) && method === "PUT") {
      const part = /^\d{1,5}$/.test(n) ? Number(n) : NaN;
      if (!(part >= 1 && part <= MAX_PARTS))
        return refuse(400, `part numbers run from 1 to ${String(MAX_PARTS)}`);
      const bytes = lengthOf(request);
      const body = request.body;
      if (body === null || !(bytes > 0 && bytes <= PART))
        return refuse(
          413,
          `a part is 1 to ${String(PART)} bytes, with a Content-Length`,
        );
      const target = await answer<{ key: string; uploadId: string }>(
        await call("GET", `/${id}/uploads/${arg}`),
      );
      const { readable, writable } = new FixedLengthStream(bytes);
      const piped = body.pipeTo(writable).then(
        () => true,
        () => false,
      );
      const uploaded = await env.packs
        .resumeMultipartUpload(target.key, target.uploadId)
        .uploadPart(part, readable)
        .catch(failure);
      if (!(await piped))
        return refuse(400, "the part was shorter than declared");
      if (uploaded instanceof Error) throw uploaded;
      return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
    }
    if (sub === "complete" && isPathEnd(afterSub) && method === "POST") {
      const res = await call(
        "POST",
        `/${id}/uploads/${arg}/complete`,
        await bounded(request, 1 << 20, "a part list"),
      );
      const { size } = await answer<{ size: number }>(res);
      return json({ path, size });
    }
  }
  return notFound();
}

export { routeRestoreService };
