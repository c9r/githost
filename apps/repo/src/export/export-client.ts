// RepoService's export, as a typed client (backend-client) for api: on S(api, export) acting on
// the caller's seal (export-service.ts). Server-only: an object streams through, so it types with
// Workers' own Response.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  type DomainStreamStub,
  fetchDomainStream,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import type { Manifest, ObjectsPage, Page } from "./export.ts";

interface ExportAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string;
}

const base = (owner: string, name: string): string =>
  "https://repo/export/" + seg(owner) + "/" + seg(name);

async function call(
  access: ExportAccess,
  url: string,
  method = "GET",
): Promise<WorkersResponse> {
  const res = await fetchDomainStream(access.RepoService, url, {
    method,
    headers: formatAuthorization(access.token),
  });
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res;
}

/** `POST /export/:owner/:name`: a snapshot started (members:admin), any open one replaced. */
async function start(
  access: ExportAccess,
  owner: string,
  name: string,
): Promise<Manifest> {
  return (await call(access, base(owner, name), "POST")).json<Manifest>();
}

/** `GET …/:id`: the open snapshot's manifest. */
async function manifest(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
): Promise<Manifest> {
  return (
    await call(access, base(owner, name) + "/" + seg(id))
  ).json<Manifest>();
}

/** `DELETE …/:id`: the snapshot ended. */
async function drop(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
): Promise<void> {
  await call(access, base(owner, name) + "/" + seg(id), "DELETE");
}

/** `GET …/:id/tables/:table?after=`: a page of a table at the moment. */
async function page(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  table: string,
  after: string,
): Promise<Page> {
  return (
    await call(
      access,
      base(owner, name) +
        "/" +
        seg(id) +
        "/tables/" +
        seg(table) +
        "?after=" +
        encodeURIComponent(after),
    )
  ).json<Page>();
}

/**
 * `GET …/:id/keys/:part?after=` (program#364): the repository's keys (`keys`), a page of their givings to
 * agents (`users`) or of their record of use (`used`), accounts by login (export-keys.ts). The JSON as it came.
 */
async function keys(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  part: string,
  after: string | null,
): Promise<unknown> {
  return (
    await call(
      access,
      base(owner, name) +
        "/" +
        seg(id) +
        "/keys/" +
        seg(part) +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<unknown>();
}

/** `GET …/:id/objects?prefix=&cursor=`: a page of the objects under one of the manifest's prefixes. */
async function objects(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  prefix: string,
  cursor: string,
): Promise<ObjectsPage> {
  const q = new URLSearchParams({ prefix });
  if (cursor !== "") q.set("cursor", cursor);
  return (
    await call(
      access,
      base(owner, name) + "/" + seg(id) + "/objects?" + q.toString(),
    )
  ).json<ObjectsPage>();
}

/** `GET …/:id/object?path=`: one object's bytes, streamed. */
async function object(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  path: string,
): Promise<WorkersResponse> {
  return await call(
    access,
    base(owner, name) +
      "/" +
      seg(id) +
      "/object?" +
      new URLSearchParams({ path }).toString(),
  );
}

/**
 * `…/restore/:owner/:name/<rest>?<query>`: a restore's call (restore-service.ts), carried as it
 * came: its method, its body streamed with its length, and RepoService's answer as it is, errors
 * included, so each route's refusal is the one RepoService states.
 */
async function restore(
  access: ExportAccess,
  owner: string,
  name: string,
  rest: readonly string[],
  query: string,
  request: {
    readonly method: string;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly length: string | null;
  },
): Promise<WorkersResponse> {
  const url =
    "https://repo/restore/" +
    seg(owner) +
    "/" +
    seg(name) +
    rest.map((r) => "/" + seg(r)).join("") +
    query;
  return await fetchDomainStream(access.RepoService, url, {
    method: request.method,
    headers: {
      ...formatAuthorization(access.token),
      ...(request.length === null ? {} : { "Content-Length": request.length }),
    },
    ...(request.body === null ? {} : { body: request.body }),
  });
}

export type { ExportAccess };
export { drop, keys, manifest, object, objects, page, restore, start };
