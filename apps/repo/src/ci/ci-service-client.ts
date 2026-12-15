// RepoService's ci route, as a typed client (backend-client): a job's log, streamed in. Server-only
// (it streams a body, so it types with Workers' own Request): api's runner route calls it.
import type { ReadableStream } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  type DomainStreamStub,
  fetchDomainStream,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Ci from "./ci.ts";

/** RepoService, and the dispatch's claims passed on as the runner presented them. */
interface CiServiceAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string;
}

/**
 * `POST /ci/:repoId/dispatches/:id/jobs/:jobId/log`: a job's log, `bytes` long, uploaded whole.
 * One subrequest (RepoService makes 3). The job, its log stored and sized by the engine's answer.
 * 411 no length, 413 past the cap, 403 another dispatch's job, 404 no such job.
 */
async function uploadJobLog(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  log: { readonly bytes: number; readonly body: ReadableStream<Uint8Array> },
): Promise<Ci.CheckVal> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      "/jobs/" +
      String(jobId) +
      "/log",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Length": String(log.bytes),
        "Content-Type": "application/octet-stream",
      },
      body: log.body,
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Ci.CheckVal>();
}

/** RepoService, and the caller's claims passed on (none: an anonymous read of a public repository). */
interface CiServiceReadAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string | undefined;
}

/**
 * `GET /ci/:repoId/jobs/:jobId/log`: a job's whole stored log, raw: its body (pipe it on, never
 * buffer it) and its size, for a Content-Length. One subrequest (RepoService makes 2). 404 while
 * the job has no log, 410 once it expired.
 */
async function downloadJobLog(
  access: CiServiceReadAccess,
  repoId: number,
  jobId: number,
): Promise<{
  /** Workers' own stream (imported, so a DOM build such as web's types it the same): its bytes. */
  readonly body: ReadableStream;
  readonly size: number;
}> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" + String(repoId) + "/jobs/" + String(jobId) + "/log",
    { method: "GET", headers: { ...formatAuthorization(access.token) } },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  const size = Number(response.headers.get("content-length"));
  if (response.body === null || !Number.isSafeInteger(size))
    throw new Error("RepoService's log answered no body or length");
  return { body: response.body, size };
}

export type { CiServiceAccess, CiServiceReadAccess };
export { downloadJobLog, uploadJobLog };
