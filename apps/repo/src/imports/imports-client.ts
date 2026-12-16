// RepoService's imports, as a typed client (backend-client) for api: on S(api, imports) acting on
// the caller's seal (imports-service.ts). Server-only: a part streams through, so it types with
// Workers' own Request and Response.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  type DomainStreamStub,
  fetchDomainStream,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import type { ImportStarted, PartUrl, UploadedPart } from "./imports.ts";

interface ImportsAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string;
}

const base = (owner: string, name: string): string =>
  "https://repo/imports/" + seg(owner) + "/" + seg(name);

async function call(
  access: ImportsAccess,
  url: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: ReadableStream<Uint8Array> | string;
  },
): Promise<WorkersResponse> {
  const res = await fetchDomainStream(access.RepoService, url, {
    ...init,
    headers: { ...formatAuthorization(access.token), ...init.headers },
  });
  if (!res.ok && res.status !== 409 && res.status !== 422)
    throw await fromHttpErrorResponse(res);
  return res;
}

/** `POST /imports/:owner/:name` {size}: an import of `size` bytes started (contents:write). */
async function start(
  access: ImportsAccess,
  owner: string,
  name: string,
  size: number,
): Promise<ImportStarted> {
  const res = await call(access, base(owner, name), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ size }),
  });
  return await res.json<ImportStarted>();
}

/** `GET …/:id/parts/:n`: a part's presigned PUT straight to R2; 404 when the host takes parts through PUT. */
async function partUrl(
  access: ImportsAccess,
  owner: string,
  name: string,
  id: string,
  part: number,
): Promise<PartUrl> {
  const res = await call(
    access,
    base(owner, name) + "/" + seg(id) + "/parts/" + String(part),
    { method: "GET" },
  );
  return await res.json<PartUrl>();
}

/** `PUT …/:id/parts/:n`: a part of `bytes` bytes, streamed through to R2. */
async function putPart(
  access: ImportsAccess,
  owner: string,
  name: string,
  id: string,
  part: number,
  bytes: number,
  body: ReadableStream<Uint8Array>,
): Promise<UploadedPart> {
  // A stream of known length, so the call carries its Content-Length.
  const { readable, writable } = new FixedLengthStream(bytes);
  void body.pipeTo(writable).catch(() => undefined);
  const res = await call(
    access,
    base(owner, name) + "/" + seg(id) + "/parts/" + String(part),
    {
      method: "PUT",
      headers: { "Content-Length": String(bytes) },
      body: readable,
    },
  );
  return await res.json<UploadedPart>();
}

/** `POST …/:id/complete`: the import applied; its answer as RepoService gives it (200, 409, 422). */
async function complete(
  access: ImportsAccess,
  owner: string,
  name: string,
  id: string,
  body: string,
): Promise<WorkersResponse> {
  return await call(access, base(owner, name) + "/" + seg(id) + "/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

export type { ImportsAccess };
export { complete, partUrl, putPart, start };
