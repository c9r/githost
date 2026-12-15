// RepoService's release asset streams, as a typed client (backend-client): an upload streamed in
// and a download streamed back, on the caller's claim (a front's S(front, collab), or a principal's
// seal). Server-only: it streams bodies, so it types with Workers' own Request and Response.
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg, queryString } from "../client-url.ts";
import type * as Releases from "./releases.ts";
import type { ReleasesServiceAccess } from "./releases-download-client.ts";

/**
 * `POST /repos/:repoId/releases/:releaseId/assets?name=&label=`: upload an asset, `body` its
 * `meta.bytes` bytes, streamed through to R2 (contents:write). 201 with the `uploaded` asset. 422 a
 * name the release has, more than 1000 assets, or bytes outside 1 to 2 GiB; 400 a body of another
 * length; 404 no such release (or a draft the caller may not write).
 */
async function uploadAsset(
  access: ReleasesServiceAccess,
  repoId: number,
  releaseId: number,
  meta: Releases.AssetUploadMeta,
  body: ReadableStream<Uint8Array>,
): Promise<Releases.AssetVal> {
  // A stream of known length, so the call carries its Content-Length.
  const { readable, writable } = new FixedLengthStream(meta.bytes);
  void body.pipeTo(writable).catch(() => undefined);
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/repos/" +
      seg(repoId) +
      "/releases/" +
      seg(releaseId) +
      "/assets" +
      queryString({ name: meta.name, label: meta.label ?? null }),
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": meta.contentType,
        "Content-Length": String(meta.bytes),
      },
      body: readable,
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Releases.AssetVal>();
}

export type { ReleasesServiceAccess };
export { downloadAsset } from "./releases-download-client.ts";
export { uploadAsset };
