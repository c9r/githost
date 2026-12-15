// The CI runner's calls through api, `/api/runner/ci/…`, on its dispatch's claims (repo mints them
// with aud [api, repo]). api opens the claims itself, at no call, for the repository they name and
// to refuse a stranger early; repo's routes check them again against their own rows.
//
//   POST /api/runner/ci/dispatches/:id/jobs/:jobId/log   (raw bytes, Content-Length required)
//     → RepoService's log upload (1): the job, its log stored, sized by the engine's answer.
//   POST /api/runner/ci/dispatches/:id/jobs/:jobId/log/parts/:seq   (a live part, at most 1 MiB)
//     → RepoService's part upload (1), which counts it at the Repo and stores it through the engine. 204.
//   …/dispatches/:id/jobs/:jobId/caches[/lookup | /:cacheId[/parts/:n | /complete | /abort]]
//     → RepoService's cache door (1), as it came, its answer streamed back.
import {
  importIssuerKeys,
  openClaims,
  requireDispatchFor,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import {
  forwardCache,
  uploadJobLog,
  uploadLogPart,
} from "@githost/repo/ci-service-client";
import type { Bindings } from "../cloudflare.ts";

/** A runner call: the request and api's bindings. */
interface RunnerCall {
  readonly env: Bindings;
  readonly request: Request;
}

/** The dispatch's claims, opened at api, for dispatch `dispatchId`: the seal and its repository. */
async function dispatchOf(
  call: RunnerCall,
  dispatchId: string,
): Promise<{ readonly seal: string; readonly repoId: number }> {
  const seal = /^Bearer (\S+)$/i.exec(
    call.request.headers.get("authorization") ?? "",
  )?.[1];
  if (seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "A dispatch's claims are required",
    });
  const keys = await importIssuerKeys(
    call.env.PRINCIPAL_PUBLIC_KEYS,
    call.env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await openClaims(seal, { keys, self: "api", now: Date.now() });
  const repoId = opened.claims.kind === "dispatch" ? opened.claims.repoId : -1;
  requireDispatchFor(opened, repoId, dispatchId);
  return { seal, repoId };
}

/** POST …/dispatches/:id/jobs/:jobId/log: the job's log, streamed on to RepoService. 411 without a length. */
async function postJobLog(
  call: RunnerCall,
  dispatchId: string,
  jobId: string,
): Promise<Response> {
  const { seal, repoId } = await dispatchOf(call, dispatchId);
  if (!/^[1-9]\d{0,15}$/.test(jobId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job",
    });
  const length = call.request.headers.get("content-length");
  if (length === null || !/^\d{1,16}$/.test(length))
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "A job's log is uploaded with its Content-Length",
    });
  const job = await uploadJobLog(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    dispatchId,
    Number(jobId),
    {
      bytes: Number(length),
      body: streamOf(call.request.body),
    },
  );
  return new Response(JSON.stringify(job), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * POST …/dispatches/:id/jobs/:jobId/log/parts/:seq: live part `seq` of a running job's log,
 * streamed on to RepoService. 411 without a length; RepoService refuses past a MiB (413).
 */
async function postLogPart(
  call: RunnerCall,
  dispatchId: string,
  jobId: string,
  seq: string,
): Promise<Response> {
  const { seal, repoId } = await dispatchOf(call, dispatchId);
  if (!/^[1-9]\d{0,15}$/.test(jobId) || !/^(?:0|[1-9]\d{0,5})$/.test(seq))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job or part",
    });
  const length = call.request.headers.get("content-length");
  if (length === null || !/^\d{1,16}$/.test(length))
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "A live log part is uploaded with its Content-Length",
    });
  await uploadLogPart(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    dispatchId,
    Number(jobId),
    Number(seq),
    { bytes: Number(length), body: streamOf(call.request.body) },
  );
  return new Response(null, { status: 204 });
}

/**
 * The job's dependency-cache calls, `…/jobs/:jobId/caches…`: passed on to RepoService's cache door
 * with the dispatch's claims, as they came, and its answer streamed back.
 */
async function cacheCall(
  call: RunnerCall,
  dispatchId: string,
  jobId: string,
  rest: readonly string[],
): Promise<Response> {
  const { seal, repoId } = await dispatchOf(call, dispatchId);
  if (!/^[1-9]\d{0,15}$/.test(jobId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job",
    });
  const answer = await forwardCache(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    dispatchId,
    Number(jobId),
    rest,
    {
      method: call.request.method,
      headers: call.request.headers,
      body: call.request.body,
    },
  );
  return new Response(answer.body, {
    status: answer.status,
    headers: answer.headers,
  });
}

/** A request's body as the upload streams it: an empty stream for none. */
function streamOf(
  body: ReadableStream<Uint8Array> | null,
): ReadableStream<Uint8Array> {
  return (
    body ??
    new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    })
  );
}

export type { RunnerCall };
export { cacheCall, postLogPart, postJobLog };
