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
//   POST /api/runner/ci/dispatches/:id/jobs/:jobId/artifacts   {name, size, digest?, retentionDays?, overwrite?}
//   PUT  …/artifacts/:artifactId/parts/:n   (x-githost-upload-id; Content-Length; at most 64 MiB)
//   POST …/artifacts/:artifactId/complete {uploadId, parts} and …/abort {uploadId}
//     → RepoService's artifact upload (1), which checks at the Repo and drives R2's multipart upload.
//   GET  /api/runner/ci/dispatches/:id/runs/:runId/artifacts   and   …/dispatches/:id/artifacts/:id/zip
//     → RepoService (1): download-artifact's list of its run's artifacts, and one ZIP, streamed.
//   PUT  /api/runner/ci/dispatches/:id/jobs/:jobId/summary   (markdown, at most 1 MiB)
//     → RepoService's summary upload (1), which notes it at the Repo and puts it to R2. 201.
//   GET  /api/runner/ci/dispatches/:id/workflows                     → the Repo (1): the files at its commit
//   POST /api/runner/ci/dispatches/:id/runs                          → the Repo (1): a run registered
//   POST /api/runner/ci/dispatches/:id/settled                       → the Repo (1): the workflows it starts
//   POST /api/runner/ci/dispatches/:id/failed                        → the Repo (1): why it can't go on
//   POST /api/runner/ci/dispatches/:id/jobs/:jobId                   → the Repo (1): a job's report
//   POST /api/runner/ci/dispatches/:id/(runs|jobs)/:n/concurrency    → the Repo (1): its group
//     JSON both ways, at most MAX_ASK bytes in; the Repo checks the body whole and answers it.
//
// A job in a machine of its own calls home at `/api/runner/ci/jobs/:repoId/:jobId`, on its report
// claims (the engine mints them, for that job alone): its report there, and its log, summary,
// artifacts and caches below it, each as `…/dispatches/:id/jobs/:jobId/…` above.
import {
  importIssuerKeys,
  openClaims,
  requireDispatchFor,
  requireReportFor,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import {
  uploadSummary,
  artifactUploadCall,
  runnerArtifactRead,
  forwardCache,
  uploadJobLog,
  uploadLogPart,
} from "@githost/repo/ci-service-client";
import {
  runnerAsk,
  runningJobReport,
  type RunnerAsk,
} from "@githost/repo/ci-client";
import type { RunnerOf } from "@githost/repo/ci-path";
import type { Bindings } from "../cloudflare.ts";

/** A runner call: the request and api's bindings. */
interface RunnerCall {
  readonly env: Bindings;
  readonly request: Request;
}

/**
 * Whose calls these are, from the path: a dispatch's runner (its id), or a job in a machine of its
 * own (`/api/runner/ci/jobs/:repoId/:jobId/…`), which calls about itself alone.
 */
type RunnerCaller =
  | { readonly dispatchId: string }
  | { readonly repoId: string; readonly jobId: string };

/** The caller's claims, opened at api and checked against its path: the seal, its repository, and whose it is. */
async function callerOf(
  call: RunnerCall,
  caller: RunnerCaller,
): Promise<{
  readonly seal: string;
  readonly repoId: number;
  /** Null: the job's own. */
  readonly dispatchId: string | null;
  /** What its run's reads go by. */
  readonly of: RunnerOf;
}> {
  const seal = /^Bearer (\S+)$/i.exec(
    call.request.headers.get("authorization") ?? "",
  )?.[1];
  if (seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "A runner's claims are required",
    });
  const keys = await importIssuerKeys(
    call.env.PRINCIPAL_PUBLIC_KEYS,
    call.env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await openClaims(seal, { keys, self: "api", now: Date.now() });
  if ("jobId" in caller) {
    const repoId = idOf(caller.repoId, "repository");
    const jobId = idOf(caller.jobId, "job");
    requireReportFor(opened, repoId, jobId);
    return { seal, repoId, dispatchId: null, of: { jobId } };
  }
  const { dispatchId } = caller;
  const repoId = opened.claims.kind === "dispatch" ? opened.claims.repoId : -1;
  requireDispatchFor(opened, repoId, dispatchId);
  return { seal, repoId, dispatchId, of: { dispatchId } };
}

/** POST …/dispatches/:id/jobs/:jobId/log: the job's log, streamed on to RepoService. 411 without a length. */
async function postJobLog(
  call: RunnerCall,
  caller: RunnerCaller,
  jobId: string,
): Promise<Response> {
  const { seal, repoId, dispatchId } = await callerOf(call, caller);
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
  caller: RunnerCaller,
  jobId: string,
  seq: string,
): Promise<Response> {
  const { seal, repoId, dispatchId } = await callerOf(call, caller);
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
  caller: RunnerCaller,
  jobId: string,
  rest: readonly string[],
): Promise<Response> {
  const { seal, repoId, dispatchId } = await callerOf(call, caller);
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

/**
 * download-artifact's reads (`rest`: `/runs/:runId/artifacts` or `/artifacts/:id/zip`): the
 * dispatch's claims opened here, then RepoService (1), its answer streamed back as it came.
 */
async function artifactRead(
  call: RunnerCall,
  caller: RunnerCaller,
  rest: string,
): Promise<Response> {
  const { seal, repoId, of } = await callerOf(call, caller);
  const answer = await runnerArtifactRead(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    of,
    rest,
  );
  const headers = new Headers();
  for (const h of ["Content-Type", "Content-Length"]) {
    const v = answer.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  return new Response(answer.body, { status: answer.status, headers });
}

/** The most a step summary is (RepoService's MAX_SUMMARY), refused here before any call. */
const MAX_SUMMARY = 1 << 20;

/** PUT …/dispatches/:id/jobs/:jobId/summary: a job's step summary. 411 without a length, 413 past a MiB. */
async function putSummary(
  call: RunnerCall,
  caller: RunnerCaller,
  jobId: string,
): Promise<Response> {
  const { seal, repoId, dispatchId } = await callerOf(call, caller);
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
      message: "A summary is uploaded with its Content-Length",
    });
  if (Number(length) > MAX_SUMMARY)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message:
        "a summary is at most " +
        String(MAX_SUMMARY) +
        " bytes; truncate it with a line saying so",
    });
  await uploadSummary(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    dispatchId,
    Number(jobId),
    { bytes: Number(length), body: streamOf(call.request.body) },
  );
  return new Response(null, { status: 201 });
}

/** The most a part is (RepoService's ARTIFACT_PART), refused here before any call. */
const ARTIFACT_PART = 64 * 2 ** 20;

/**
 * An artifact upload call (`rest` the path after `/artifacts`): the dispatch's claims opened here,
 * a part's length checked (411 without one, 413 past ARTIFACT_PART) before any call, then passed on
 * to RepoService as it came, its answer with it.
 */
async function artifactCall(
  call: RunnerCall,
  caller: RunnerCaller,
  jobId: string,
  rest: string,
  method: "POST" | "PUT",
): Promise<Response> {
  const { seal, repoId, dispatchId } = await callerOf(call, caller);
  if (!/^[1-9]\d{0,15}$/.test(jobId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job",
    });
  const length = call.request.headers.get("content-length");
  if (method === "PUT") {
    if (length === null || !/^\d{1,16}$/.test(length))
      throw new HttpError({
        status: 411,
        type: "length-required",
        message: "An artifact part is uploaded with its Content-Length",
      });
    if (Number(length) > ARTIFACT_PART)
      throw new HttpError({
        status: 413,
        type: "too-large",
        message: "a part is at most " + String(ARTIFACT_PART) + " bytes",
      });
  }
  const headers: Record<string, string> = {
    "Content-Type":
      call.request.headers.get("content-type") ?? "application/octet-stream",
  };
  if (length !== null) headers["Content-Length"] = length;
  const uploadId = call.request.headers.get("x-githost-upload-id");
  if (uploadId !== null) headers["x-githost-upload-id"] = uploadId;
  const answer = await artifactUploadCall(
    { RepoService: call.env.RepoService, token: seal },
    repoId,
    dispatchId,
    Number(jobId),
    rest,
    { method, headers, body: streamOf(call.request.body) },
  );
  return new Response(answer.body, {
    status: answer.status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** A runner's JSON ask's most bytes: a registration of 256 jobs, or a report of its steps, fits well within. */
const MAX_ASK = 1024 * 1024;

/** An id in a path: a positive whole number, else 404. */
function idOf(raw: string, what: string): number {
  if (!/^[1-9]\d{0,15}$/.test(raw))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such " + what,
    });
  return Number(raw);
}

/** The request's JSON body, at most MAX_ASK bytes (413 past it, 400 when it isn't JSON); {} for none. */
async function jsonOf(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_ASK)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "A runner's ask is at most 1 MiB",
    });
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "The body is not JSON",
    });
  }
}

/** The runner's ask of the dispatch it runs, passed on to the Repo on the dispatch's claims (1). */
async function askRepo(
  call: RunnerCall,
  dispatchId: string,
  ask: (body: unknown) => RunnerAsk,
): Promise<Response> {
  const { seal, repoId } = await callerOf(call, { dispatchId });
  const body = call.request.method === "GET" ? {} : await jsonOf(call.request);
  const answer = await runnerAsk(
    { RepoDomain: call.env.RepoDomain, token: seal },
    repoId,
    dispatchId,
    ask(body),
  );
  return new Response(JSON.stringify(answer), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** GET …/dispatches/:id/workflows: the dispatch's workflow files at its commit. */
const getWorkflows = (call: RunnerCall, dispatchId: string) =>
  askRepo(call, dispatchId, () => ({ kind: "workflows" }));

/** POST …/dispatches/:id/runs: a run the runner made of one workflow. */
const postRun = (call: RunnerCall, dispatchId: string) =>
  askRepo(call, dispatchId, (body) => ({ kind: "register", body }));

/** POST …/dispatches/:id/settled: the workflows the runner starts; the other placeholders go. */
const postSettled = (call: RunnerCall, dispatchId: string) =>
  askRepo(call, dispatchId, (body) => ({ kind: "settled", body }));

/** POST …/dispatches/:id/failed: the runner can't go on; what it leaves ends failed, saying why. */
const postFailed = (call: RunnerCall, dispatchId: string) =>
  askRepo(call, dispatchId, (body) => ({ kind: "failed", body }));

/** POST …/dispatches/:id/jobs/:jobId: a job's report; the answer says whether to stop, and its token. */
const postJobReport = (call: RunnerCall, dispatchId: string, jobId: string) => {
  const id = idOf(jobId, "job");
  return askRepo(call, dispatchId, (body) => ({
    kind: "report",
    jobId: id,
    body,
  }));
};

/** POST /api/runner/ci/jobs/:repoId/:jobId: a running job's report of itself, on its report claims. */
async function postRunningJob(
  call: RunnerCall,
  caller: { readonly repoId: string; readonly jobId: string },
): Promise<Response> {
  const { seal, repoId } = await callerOf(call, caller);
  const answer = await runningJobReport(
    { RepoDomain: call.env.RepoDomain, token: seal },
    repoId,
    idOf(caller.jobId, "job"),
    await jsonOf(call.request),
  );
  return new Response(JSON.stringify(answer), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** POST …/dispatches/:id/(runs|jobs)/:n/concurrency: a place in a `concurrency:` group, or a poll. */
const postConcurrency = (
  call: RunnerCall,
  dispatchId: string,
  of: "runs" | "jobs",
  n: string,
) => {
  const id = idOf(n, of === "runs" ? "run" : "job");
  return askRepo(call, dispatchId, (body) => ({
    kind: "concurrency",
    of,
    id,
    body,
  }));
};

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

export type { RunnerCall, RunnerCaller };
export {
  cacheCall,
  postLogPart,
  postJobLog,
  artifactCall,
  artifactRead,
  putSummary,
  getWorkflows,
  postConcurrency,
  postJobReport,
  postRunningJob,
  postRun,
  postFailed,
  postSettled,
};
