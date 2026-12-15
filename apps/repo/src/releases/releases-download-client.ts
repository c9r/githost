// RepoService's release asset download, as a typed client (backend-client): the bytes streamed
// back on the caller's claim (a front's S(front, collab), or a principal's seal). Its own module so
// a front that only downloads (web) needs none of the upload's Workers globals.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";

/** RepoService as a streamed body's caller holds it, and the caller's claim. */
interface ReleasesServiceAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string;
}

/**
 * `GET /repos/:repoId/releases/assets/:assetId`: an asset's bytes (contents:read; a draft's,
 * contents:write), counted as a download: the answer as RepoService gives it, its body streaming
 * from R2, with Content-Type, Content-Length and `Content-Disposition: attachment`. 404 no such
 * uploaded asset.
 */
async function downloadAsset(
  access: ReleasesServiceAccess,
  repoId: number,
  assetId: number,
): Promise<WorkersResponse> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/repos/" + seg(repoId) + "/releases/assets/" + seg(assetId),
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

export type { ReleasesServiceAccess };
export { downloadAsset };
