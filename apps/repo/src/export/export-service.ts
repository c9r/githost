// RepoService's `/export/:owner/:name/…`: api's export routes (S(api, export) on the caller's seal),
// carried to the repository's RepoDomain and R2. Objects stream from R2 here, never through the
// Domain (system-design.md); the Domain answers who may and what the snapshot holds.
//
// - `POST …` → 201 Manifest: the directory, RepoDomain. 2 subrequests.
// - `GET …/:id`, `DELETE …/:id`, `GET …/:id/tables/:table?after=` → the directory, RepoDomain. 2.
// - `GET …/:id/keys/:part?after=` → the directory, RepoDomain (its directory read and the keys object
//   are the Domain's, export-keys.ts). 2.
// - `GET …/:id/objects?prefix=i&cursor=` → ObjectsPage: the directory, RepoDomain (the manifest), one
//   R2 list of at most OBJECTS_PAGE (B-4). 3.
// - `GET …/:id/object?path=` → the bytes: the directory, RepoDomain (the manifest), one R2 get, a
//   listed pack or under a listed prefix only (B-5). 3.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { EXPORT_ID } from "./export-http.ts";
import {
  requireExportClaims,
  OBJECTS_PAGE,
  fillPath,
  objectKey,
  type Manifest,
  type ObjectsPage,
} from "./export.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const invalid = (message: string): never => {
  throw new HttpError({ status: 400, type: "validation", message });
};
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

async function routeExportService(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireExportClaims(await getAuthClaims(request, { keys, self: "repo" }));
  const [owner = "", afterOwner] = nextPathSegment(routing.path);
  const [name = "", rest] = nextPathSegment(afterOwner);
  if (owner === "" || name === "") return notFound();
  const repoId = (await repoByName(reads(env.directory), owner, name))?.id;
  if (repoId === undefined) return notFound();
  const repo = env.RepoDomain.getByName(storageKey(repoId));
  const url = new URL(request.url);
  /** The Domain's answer to the same call under /export, passed on as it is. */
  const forward = (path: string): Promise<Response> =>
    repo.fetch("https://repo/export" + path + url.search, {
      method: request.method,
      headers: { Authorization: request.headers.get("Authorization") ?? "" },
    });
  if (isPathEnd(rest))
    return request.method === "POST" ? await forward("") : notFound();
  const [id = "", afterId] = nextPathSegment(rest);
  if (!EXPORT_ID.test(id)) return notFound();
  const [what, afterWhat] = nextPathSegment(afterId);
  if (what === "objects" || what === "object") {
    if (request.method !== "GET" || !isPathEnd(afterWhat)) return notFound();
    const res = await forward("/" + id);
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const m = await res.json<Manifest>();
    return what === "objects"
      ? json(await listObjects(env, m, repoId, url))
      : await getObject(env, m, repoId, url);
  }
  return await forward("/" + id + afterId);
}

/** A page of the objects under the manifest's prefix `prefix` (its index), as manifest paths (B-4). */
async function listObjects(
  env: Env,
  m: Manifest,
  repoId: number,
  url: URL,
): Promise<ObjectsPage> {
  const raw = url.searchParams.get("prefix") ?? "0";
  const prefix = /^\d{1,4}$/.test(raw) ? m.prefixes[Number(raw)] : undefined;
  if (prefix === undefined)
    return invalid("prefix must name one of the export's prefixes by index");
  const filled = fillPath(prefix, repoId);
  const cursor = url.searchParams.get("cursor") ?? "";
  const listed = await env.packs.list({
    prefix: filled,
    limit: OBJECTS_PAGE,
    ...(cursor === "" ? {} : { cursor }),
  });
  return {
    objects: listed.objects.map((o) => ({
      path: prefix + o.key.slice(filled.length),
      size: o.size,
    })),
    cursor: listed.truncated ? listed.cursor : null,
  };
}

/** One object the export holds, streamed from R2 (B-5: no path outside it). */
async function getObject(
  env: Env,
  m: Manifest,
  repoId: number,
  url: URL,
): Promise<Response> {
  const path = url.searchParams.get("path") ?? "";
  const key = objectKey(m, path, repoId, "export");
  if (key === undefined)
    return invalid(
      "path must be a pack or an object under a prefix the export lists",
    );
  const object = await env.packs.get(key);
  if (object === null) return notFound();
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}

export { routeExportService };
