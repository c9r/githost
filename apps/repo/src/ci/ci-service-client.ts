// RepoService's ci routes, as a typed client (backend-client): a job's log, streamed in and out, and
// a run's logs as one ZIP. Server-only (they stream bodies, so they type with Workers' own Request):
// api's routes and web's downloads call them.
import type {
  ReadableStream,
  Response as WorkersResponse,
} from "@cloudflare/workers-types";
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

/**
 * RepoService's live part upload: part `seq` of a running job's log, `bytes` long (at most a MiB),
 * on the dispatch's claims. The Repo counts it and grants its key; the engine stores it.
 */
async function uploadLogPart(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  seq: number,
  log: { readonly bytes: number; readonly body: ReadableStream<Uint8Array> },
): Promise<void> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      "/jobs/" +
      String(jobId) +
      "/log/parts/" +
      String(seq),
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
  await response.body?.cancel();
}

/**
 * `…/ci/:repoId/dispatches/:id/jobs/:jobId/caches/<rest>`: the runner's dependency-cache call,
 * passed on to RepoService as it came (method, body, its length and type, the upload id), and its
 * answer passed back, streamed. One subrequest (RepoService makes at most 3).
 */
async function forwardCache(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  rest: readonly string[],
  request: {
    readonly method: string;
    readonly headers: { get(name: string): string | null };
    readonly body: ReadableStream<Uint8Array> | null;
  },
): Promise<WorkersResponse> {
  const headers: Record<string, string> = formatAuthorization(access.token);
  for (const name of [
    "content-length",
    "content-type",
    "x-githost-upload-id",
  ]) {
    const v = request.headers.get(name);
    if (v !== null) headers[name] = v;
  }
  const hasBody = request.method === "POST" || request.method === "PUT";
  return await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      "/jobs/" +
      String(jobId) +
      "/caches" +
      rest.map((r) => "/" + encodeURIComponent(r)).join(""),
    {
      method: request.method,
      headers,
      ...(hasBody && request.body !== null ? { body: request.body } : {}),
    },
  );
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

/**
 * `GET /ci/:repoId/jobs/:jobId/summary`: what a job wrote to GITHUB_STEP_SUMMARY, markdown of at
 * most 1 MiB. One subrequest (RepoService makes 2). 404 when it wrote none.
 */
async function downloadJobSummary(
  access: CiServiceReadAccess,
  repoId: number,
  jobId: number,
): Promise<{ readonly body: ReadableStream; readonly size: number }> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" + String(repoId) + "/jobs/" + String(jobId) + "/summary",
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  const size = Number(response.headers.get("content-length"));
  if (response.body === null || !Number.isSafeInteger(size))
    throw new Error("RepoService's summary answered no body or length");
  return { body: response.body, size };
}

/** A run's logs ZIP's file name, as GitHub's Content-Disposition names it. */
function runLogsFilename(runId: number): string {
  return "logs_" + String(runId) + ".zip";
}

/**
 * A run's logs download, as RepoService answers it: a short-lived URL to fetch it from (where R2's
 * S3 credentials are set), its bytes, or word that another download is building it and when to
 * ask again.
 */
type RunLogsDownload =
  | { readonly kind: "redirect"; readonly url: string }
  | {
      readonly kind: "zip";
      /** Workers' own stream (imported, so a DOM build such as web's types it the same). */
      readonly body: ReadableStream;
      readonly size: number;
    }
  | { readonly kind: "building"; readonly retryAfter: number };

/**
 * `GET /ci/:repoId/runs/:runId[/attempts/:attempt]/logs`: a run attempt's logs as one ZIP (the
 * latest attempt's when `attempt` is undefined), built on its first download. One subrequest
 * (RepoService makes at most 4). Its redirect isn't followed: the URL is the caller's to hand on.
 * 404 until every job of the attempt finished, or for a run the caller can't read; 410 expired.
 */
async function downloadRunLogs(
  access: CiServiceReadAccess,
  repoId: number,
  runId: number,
  attempt: number | undefined,
): Promise<RunLogsDownload> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/runs/" +
      String(runId) +
      (attempt === undefined ? "" : "/attempts/" + String(attempt)) +
      "/logs",
    {
      method: "GET",
      headers: { ...formatAuthorization(access.token) },
      redirect: "manual",
    },
  );
  if (response.status === 302) {
    const url = response.headers.get("location");
    await response.body?.cancel();
    if (url === null) throw new Error("RepoService's redirect named no URL");
    return { kind: "redirect", url };
  }
  if (response.status === 202) {
    await response.body?.cancel();
    const after = Number(response.headers.get("retry-after"));
    return {
      kind: "building",
      retryAfter: Number.isSafeInteger(after) && after > 0 ? after : 5,
    };
  }
  if (!response.ok) throw await fromHttpErrorResponse(response);
  const size = Number(response.headers.get("content-length"));
  if (response.body === null || !Number.isSafeInteger(size))
    throw new Error("RepoService's logs ZIP answered no body or length");
  return { kind: "zip", body: response.body, size };
}

/**
 * `GET /ci/:repoId/artifacts/:artifactId/zip`: an artifact's ZIP, streamed (pipe it on, never
 * buffer it), with its length and name. One subrequest (RepoService makes 2). 410 once expired.
 */
async function downloadArtifact(
  access: CiServiceReadAccess,
  repoId: number,
  artifactId: number,
): Promise<WorkersResponse> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/artifacts/" +
      String(artifactId) +
      "/zip",
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/**
 * The runner's artifact upload calls, passed on to RepoService as they came:
 * `…/dispatches/:id/jobs/:jobId/artifacts` and below it `/:artifactId/parts/:n`, `/complete` and
 * `/abort`. `rest` is the path after `/artifacts`. One subrequest (RepoService makes at most 3).
 */
async function artifactUploadCall(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  rest: string,
  init: {
    readonly method: "POST" | "PUT";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: ReadableStream<Uint8Array>;
  },
): Promise<WorkersResponse> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      "/jobs/" +
      String(jobId) +
      "/artifacts" +
      rest,
    {
      method: init.method,
      headers: { ...formatAuthorization(access.token), ...init.headers },
      body: init.body,
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/**
 * `PUT /ci/:repoId/dispatches/:id/jobs/:jobId/summary`: a job's step summary, `bytes` long (at most
 * 1 MiB). One subrequest (RepoService makes 2).
 */
async function uploadSummary(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  summary: {
    readonly bytes: number;
    readonly body: ReadableStream<Uint8Array>;
  },
): Promise<void> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      "/jobs/" +
      String(jobId) +
      "/summary",
    {
      method: "PUT",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Length": String(summary.bytes),
        "Content-Type": "text/markdown; charset=utf-8",
      },
      body: summary.body,
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  await response.body?.cancel();
}

/**
 * The runner's artifact reads for download-artifact, on its dispatch's claims, passed on to
 * RepoService: `rest` is `/runs/:runId/artifacts` (its run's list) or `/artifacts/:id/zip` (one
 * ZIP, streamed). One subrequest (RepoService makes at most 2).
 */
async function runnerArtifactRead(
  access: CiServiceAccess,
  repoId: number,
  dispatchId: string,
  rest: string,
): Promise<WorkersResponse> {
  const response = await fetchDomainStream(
    access.RepoService,
    "https://repo/ci/" +
      String(repoId) +
      "/dispatches/" +
      encodeURIComponent(dispatchId) +
      rest,
    { method: "GET", headers: formatAuthorization(access.token) },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

export type { CiServiceAccess, CiServiceReadAccess, RunLogsDownload };
export {
  runnerArtifactRead,
  uploadSummary,
  artifactUploadCall,
  downloadArtifact,
  downloadJobLog,
  downloadJobSummary,
  downloadRunLogs,
  runLogsFilename,
  uploadJobLog,
  uploadLogPart,
  forwardCache,
};
