// The ci aspect's service route (RepoService): a job's log, uploaded whole by the runner when the job
// ends, under its dispatch's claims (program design/ci.md, "Logs"). api passes the request on as it
// came; repo's Worker is the one that binds the engine (config/workers.ts's DAG).
//
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/log   (raw bytes, Content-Length required)
//   GET  /ci/:repoId/jobs/:jobId/log                   (the whole log, raw, with its length: 2)
//
// Bound: 3 subrequests. The Repo's grant for the job's log key (its route checks the claims and the
// job), the engine's put, then the Repo recording the size the engine answered, not the runner's
// word. A body with no Content-Length is refused (411), and one past LOG_MAX_BYTES too (413), before
// any call: the engine's put is fixed-length.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { EngineServiceClient } from "@githost/engine/contract";
import type { Env } from "../cloudflare.ts";
import * as CiClient from "./ci-client.ts";
import { LOG_MAX_BYTES } from "./ci-logs-ops.ts";

/** The engine's log put, as RepoService calls it (a test gives a fake). */
type LogPut = EngineServiceClient["logPut"];
/** The engine's whole-log get, as RepoService calls it (a test gives a fake). */
type LogGet = EngineServiceClient["logGet"];

/** The engine's log calls RepoService makes. */
interface LogPorts {
  readonly logPut: LogPut;
  readonly logGet: LogGet;
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `:repoId/dispatches/:id/jobs/:jobId/log` below `/ci`: the ids, else 404. */
function logPath(path: string): {
  repoId: number;
  dispatchId: string;
  jobId: number;
} {
  const parts = path.split("/").slice(1);
  const [repo, dispatches, dispatchId, jobs, job, log] = parts;
  if (
    parts.length !== 6 ||
    repo === undefined ||
    !/^[1-9]\d{0,15}$/.test(repo) ||
    dispatches !== "dispatches" ||
    dispatchId === undefined ||
    dispatchId === "" ||
    jobs !== "jobs" ||
    job === undefined ||
    !/^[1-9]\d{0,15}$/.test(job) ||
    log !== "log"
  )
    return notFound();
  let id: string;
  try {
    id = decodeURIComponent(dispatchId);
  } catch {
    // A malformed escape names no dispatch.
    return notFound();
  }
  return { repoId: Number(repo), dispatchId: id, jobId: Number(job) };
}

/** The request's bearer token: the dispatch's claims, which the Repo's route checks. */
function bearerOf(request: Request): string {
  const token = /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (token === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "The dispatch's claims are required",
    });
  return token;
}

/** The body's declared length: 411 without one, 413 past LOG_MAX_BYTES. */
function lengthOf(request: Request): number {
  const header = request.headers.get("content-length");
  if (header === null || !/^\d{1,16}$/.test(header))
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "A job's log is uploaded with its Content-Length",
    });
  const bytes = Number(header);
  if (bytes > LOG_MAX_BYTES)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "A job's log is at most " + String(LOG_MAX_BYTES) + " bytes",
    });
  return bytes;
}

/** The request's body, or an empty one for a log of no bytes. */
function bodyOf(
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

/** `:repoId/jobs/:jobId/log` below `/ci`: the ids, or undefined for any other path. */
function downloadPath(
  path: string,
): { repoId: number; jobId: number } | undefined {
  const parts = path.split("/").slice(1);
  const [repo, jobs, job, log] = parts;
  if (
    parts.length !== 4 ||
    repo === undefined ||
    !/^[1-9]\d{0,15}$/.test(repo) ||
    jobs !== "jobs" ||
    job === undefined ||
    !/^[1-9]\d{0,15}$/.test(job) ||
    log !== "log"
  )
    return undefined;
  return { repoId: Number(repo), jobId: Number(job) };
}

/**
 * GET /ci/:repoId/jobs/:jobId/log: a job's whole stored log, streamed raw with its length, under
 * the caller's own claims (passed on as they came). 2 subrequests: the Repo's plan, which checks
 * actions:read and the log's state and mints a read grant for its one key; then the engine's get,
 * whose body is piped out, never held.
 */
async function downloadLog(
  routing: Routing<Env>,
  at: { readonly repoId: number; readonly jobId: number },
  logGet: LogGet,
): Promise<Response> {
  const { env, request } = routing;
  const header = request.headers.get("authorization");
  const token =
    header === null ? undefined : /^Bearer (\S+)$/i.exec(header)?.[1];
  const plan = await CiClient.logDownloadPlan(
    { RepoDomain: env.RepoDomain, token },
    at.repoId,
    at.jobId,
  );
  const got = await logGet(
    { EngineService: env.EngineService },
    { grant: plan.grant, scope: plan.scope, key: plan.key },
  );
  return new Response(got.body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(got.size),
    },
  });
}

/** `/ci` in repo's service scope. */
async function routeCiService(
  routing: Routing<Env>,
  ports: LogPorts,
): Promise<Response> {
  const { env, request } = routing;
  const download = downloadPath(routing.path);
  if (download !== undefined) {
    if (request.method !== "GET")
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
    return downloadLog(routing, download, ports.logGet);
  }
  const logPut = ports.logPut;
  const at = logPath(routing.path);
  if (request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const token = bearerOf(request);
  const bytes = lengthOf(request);
  const access = { RepoDomain: env.RepoDomain, token };
  const upload = await CiClient.logUpload(
    access,
    at.repoId,
    at.dispatchId,
    at.jobId,
  );
  const stored = await logPut(
    { EngineService: env.EngineService },
    { grant: upload.grant, scope: upload.scope, key: upload.key, bytes },
    bodyOf(request.body),
  );
  const job = await CiClient.logStored(
    access,
    at.repoId,
    at.dispatchId,
    at.jobId,
    { bytes: stored.bytes },
  );
  return new Response(JSON.stringify(job), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export type { LogGet, LogPorts, LogPut };
export { routeCiService };
