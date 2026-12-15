// The ci aspect's service routes (RepoService): a job's log, uploaded whole by the runner when the
// job ends, under its dispatch's claims (program design/ci.md, "Logs"), and read back; and a run
// attempt's logs as one ZIP. api passes the request on as it came; repo's Worker is the one that
// binds the engine (config/workers.ts's DAG) and the engine's bucket.
//
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/log   (raw bytes, Content-Length required)
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/log/parts/:seq   (a live part, at most 1 MiB: 2)
//   GET  /ci/:repoId/jobs/:jobId/log                   (the whole log, raw, with its length: 2)
//   GET  /ci/:repoId/runs/:runId[/attempts/:n]/logs    (the attempt's logs ZIP: at most 4)
//
// A run's logs ZIP: the Repo's claim (1), and for the download that takes the attempt's mark,
// EngineDomain's build (1) and the Repo's built or release (1); then a 302 to a presigned R2 GET
// (local crypto, no call), or the ZIP streamed from one R2 get (1). The Container reads the jobs'
// logs, one egress invocation each, so no count here grows with the jobs.
//
// Bound: 3 subrequests. The Repo's grant for the job's log key (its route checks the claims and the
// job), the engine's put, then the Repo recording the size the engine answered, not the runner's
// word. A body with no Content-Length is refused (411), and one past LOG_MAX_BYTES too (413), before
// any call: the engine's put is fixed-length. A live part, while the job runs: the Repo's grant for
// the part's key, which counts it (1), and the engine's put (1); 204.
import { HttpError } from "@githost/lib/http-error";
import { directR2, presignGet } from "@githost/lib/presign";
import type { Routing } from "@githost/lib/routing";
import type {
  EngineDomainClient,
  EngineServiceClient,
} from "@githost/engine/contract";
import type { Env } from "../cloudflare.ts";
import type * as Ci from "./ci.ts";
import type { CollabAccess } from "../issues/issues-client.ts";
import { routeArtifactsService } from "./ci-artifacts-service.ts";
import * as CiClient from "./ci-client.ts";
import { LOG_MAX_BYTES, LOG_PART_MAX_BYTES } from "./ci-logs-ops.ts";
import { runLogsFilename } from "./ci-service-client.ts";
import { routeCacheService } from "./ci-cache-service.ts";

/** The engine's log put, as RepoService calls it (a test gives a fake). */
type LogPut = EngineServiceClient["logPut"];
/** The engine's whole-log get, as RepoService calls it (a test gives a fake). */
type LogGet = EngineServiceClient["logGet"];
/** EngineDomain's logs ZIP build, as RepoService calls it (a test gives a fake). */
type LogsZip = EngineDomainClient["logsZip"];

/** The engine's log calls RepoService makes. */
interface LogPorts {
  readonly logPut: LogPut;
  readonly logGet: LogGet;
  readonly logsZip: LogsZip;
}

/** How long a run's logs ZIP's presigned GET holds, in seconds (GitHub's download URL: a minute). */
const RUN_LOGS_URL_S = 60;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * `:repoId/dispatches/:id/jobs/:jobId/log[/parts/:seq]` below `/ci`: the ids, and the live part's
 * seq (null for the whole log), else 404.
 */
function logPath(path: string): {
  repoId: number;
  dispatchId: string;
  jobId: number;
  seq: number | null;
} {
  const parts = path.split("/").slice(1);
  const [repo, dispatches, dispatchId, jobs, job, log, partsSeg, seqSeg] =
    parts;
  const part = parts.length === 8;
  if (
    part &&
    (partsSeg !== "parts" ||
      seqSeg === undefined ||
      !/^(?:0|[1-9]\d{0,5})$/.test(seqSeg))
  )
    return notFound();
  if (
    (parts.length !== 6 && !part) ||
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
  return {
    repoId: Number(repo),
    dispatchId: id,
    jobId: Number(job),
    seq: part ? Number(seqSeg) : null,
  };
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

/** The body's declared length: 411 without one, 413 past `most` (LOG_MAX_BYTES, or a part's). */
function lengthOf(request: Request, most: number): number {
  const header = request.headers.get("content-length");
  if (header === null || !/^\d{1,16}$/.test(header))
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "A job's log is uploaded with its Content-Length",
    });
  const bytes = Number(header);
  if (bytes > most)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message:
        (most === LOG_MAX_BYTES ? "A job's log" : "A live log part") +
        " is at most " +
        String(most) +
        " bytes",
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

/** `:repoId/runs/:runId[/attempts/:attempt]/logs` below `/ci`: the ids, or undefined. */
function runLogsPath(path: string):
  | {
      readonly repoId: number;
      readonly runId: number;
      readonly attempt: number | undefined;
    }
  | undefined {
  const m =
    /^\/([1-9]\d{0,15})\/runs\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,5}))?\/logs$/.exec(
      path,
    );
  if (m === null) return undefined;
  return {
    repoId: Number(m[1]),
    runId: Number(m[2]),
    attempt: m[3] === undefined ? undefined : Number(m[3]),
  };
}

/** The caller's bearer token, passed on as it came; undefined: an anonymous read. */
function readerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  return header === null ? undefined : /^Bearer (\S+)$/i.exec(header)?.[1];
}

/**
 * GET /ci/:repoId/runs/:runId[/attempts/:attempt]/logs: a run attempt's logs as one ZIP, under
 * the caller's own claims. The Repo's claim decides who reads it and where it stands (1). Built:
 * served. Building for another download: 202 with Retry-After. Else this download took the mark
 * and builds it: EngineDomain's /logs/zip (1), then the Repo's built (1), or on a failure its
 * release (1), so the next download builds at once rather than after the mark's timeout. Served
 * as a 302 to a presigned GET valid RUN_LOGS_URL_S where R2's S3 credentials are set (no call),
 * else streamed from one R2 get (1), never held. At most 4 subrequests.
 */
async function downloadRunLogs(
  routing: Routing<Env>,
  at: {
    readonly repoId: number;
    readonly runId: number;
    readonly attempt: number | undefined;
  },
  logsZip: LogsZip,
): Promise<Response> {
  const { env, request } = routing;
  const access = {
    RepoDomain: env.RepoDomain,
    token: readerToken(request),
  };
  const claimed = await CiClient.claimRunLogs(
    access,
    at.repoId,
    at.runId,
    at.attempt,
  );
  if (claimed.state === "building")
    return new Response(
      JSON.stringify({
        message: "The run's logs are being prepared; try again shortly",
      }),
      {
        status: 202,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(claimed.retryAfter),
        },
      },
    );
  const built =
    claimed.state === "built"
      ? claimed
      : await buildRunLogs(env, access, at.repoId, claimed, logsZip);
  return serveRunLogs(env, built);
}

/** The claim's build: EngineDomain's, then the mark settled built, or let go if it failed. */
async function buildRunLogs(
  env: Env,
  access: CollabAccess,
  repoId: number,
  claim: Ci.RunLogsBuild,
  logsZip: LogsZip,
): Promise<Ci.RunLogsBuilt> {
  let bytes: number;
  try {
    ({ bytes } = await logsZip(
      { EngineDomain: env.EngineDomain },
      {
        grant: claim.grant,
        scope: claim.scope,
        key: claim.key,
        jobs: [...claim.jobs],
      },
    ));
  } catch (e) {
    // The build failed: its mark let go. A release that fails too leaves the mark to its timeout.
    await CiClient.releaseRunLogs(
      access,
      repoId,
      claim.runId,
      claim.attempt,
      claim.token,
    ).catch((r: unknown) => {
      console.error(r);
    });
    throw e;
  }
  return CiClient.runLogsBuilt(access, repoId, claim.runId, claim.attempt, {
    token: claim.token,
    bytes,
  });
}

/** A built ZIP to its downloader: a 302 to a presigned GET, or its bytes from one R2 get. */
async function serveRunLogs(
  env: Env,
  built: Ci.RunLogsBuilt,
): Promise<Response> {
  const filename = runLogsFilename(built.runId);
  const disposition = "attachment; filename=" + filename;
  const r2 = directR2(env);
  if (r2 !== undefined)
    return new Response(null, {
      status: 302,
      headers: {
        Location: await presignGet(r2, built.key, new Date(), RUN_LOGS_URL_S, {
          contentType: "application/zip",
          contentDisposition: disposition,
        }),
        "Cache-Control": "no-store",
      },
    });
  const obj = await env.packs.get(built.key);
  if (obj === null)
    throw new HttpError({
      status: 410,
      type: "expired",
      message: "the logs of workflow run " + String(built.runId) + " are gone",
    });
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(obj.size),
      "Content-Disposition": disposition,
      "Cache-Control": "private, no-store",
    },
  });
}

/** `/ci` in repo's service scope. */
async function routeCiService(
  routing: Routing<Env>,
  ports: LogPorts,
): Promise<Response> {
  const { env, request } = routing;
  const cache = await routeCacheService(routing);
  if (cache !== undefined) return cache;
  const artifacts = await routeArtifactsService(routing);
  if (artifacts !== undefined) return artifacts;
  const runLogs = runLogsPath(routing.path);
  if (runLogs !== undefined) {
    if (request.method !== "GET")
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
    return downloadRunLogs(routing, runLogs, ports.logsZip);
  }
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
  const access = { RepoDomain: env.RepoDomain, token };
  // A live part: the Repo's grant, which counts it (1), then the engine's put (1).
  if (at.seq !== null) {
    const bytes = lengthOf(request, LOG_PART_MAX_BYTES);
    const upload = await CiClient.logPartUpload(
      access,
      at.repoId,
      at.dispatchId,
      at.jobId,
      at.seq,
    );
    await logPut(
      { EngineService: env.EngineService },
      { grant: upload.grant, scope: upload.scope, key: upload.key, bytes },
      bodyOf(request.body),
    );
    return new Response(null, { status: 204 });
  }
  const bytes = lengthOf(request, LOG_MAX_BYTES);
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

export type { LogGet, LogPorts, LogPut, LogsZip };
export { routeCiService };
