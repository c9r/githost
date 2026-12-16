// The ci aspect's handlers: every route of CI_ROUTES, matched within its own table (as the pulls and
// merge handlers). can() once at the route; CiOps or CiSql does the rest over the aspect's rows.
import { requireDispatchFor } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, writerOrJob } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { actingOf } from "../repo/acting.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Ci from "./ci.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiArtifactsOps from "./ci-artifacts-ops.ts";
import * as CiControlOps from "./ci-control-ops.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobRateOps from "./ci-job-rate-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiLogsOps from "./ci-logs-ops.ts";
import * as CiOps from "./ci-ops.ts";
import * as CiRetentionOps from "./ci-retention-ops.ts";
import { CI_ROUTES } from "./ci-routes.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiStopOps from "./ci-stop-ops.ts";
import * as CiCachesOps from "./ci-caches-ops.ts";
import * as CiSql from "./ci-sql.ts";

const STATUSES: readonly Ci.Status[] = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
];

const CONCLUSIONS: readonly Ci.Conclusion[] = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
];

const STATES: readonly Ci.StatusState[] = [
  "error",
  "failure",
  "pending",
  "success",
];

const optMillis = (v: unknown, field: string): number | undefined =>
  v === undefined
    ? undefined
    : typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? v
      : Parse.contract(field + " must be a time in ms");

/**
 * A CI request body, at most MAX_BODY bytes: read as it streams, so a larger one is refused (413)
 * before it's held whole. A check run's three output fields at 65535 characters each fit; nothing
 * the runner or a reporter sends needs more.
 */
const MAX_BODY = 1024 * 1024;

async function readBody(request: Request): Promise<unknown> {
  const tooLarge = (): never => {
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "A CI request body is at most " + String(MAX_BODY) + " bytes",
    });
  };
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY)
    tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (;;) {
    if (reader === undefined) break;
    // A byte stream's chunks are Uint8Array (as the engine's json-within.ts reads them).
    const read: unknown = await reader.read();
    const value: unknown =
      typeof read === "object" && read !== null
        ? Reflect.get(read, "value")
        : undefined;
    if (!(value instanceof Uint8Array)) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return Parse.contract("Body is not JSON");
  }
}

/** A concurrency ask's group: the body when it names one; `{}` (or none) asks again. */
function groupOf(body: unknown): unknown {
  return typeof body === "object" &&
    body !== null &&
    Object.keys(body).length > 0
    ? body
    : undefined;
}

/** A 422 for a body GitHub's validation refuses. */
function invalid(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/**
 * Who reads Actions variables: anyone with a role here, as GitHub has it (collaborator access), or
 * the owner's agent (can()'s `inside`). Sight of a public repository isn't enough, nor is a token or
 * an agent's grant that lacks variables:read or leaves this repository out.
 */
async function readsVariables(access: Repo.ContextAccess): Promise<void> {
  const { inside } = await can(access, "variables:read");
  if (!inside)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "reading Actions variables needs a role here, or being the owner's agent, and variables:read on a fine-grained token",
    });
}

/** PUT /ci/workflows/enabled's body. */
function parseWorkflowEnable(body: unknown): Ci.WorkflowEnable {
  const b = Parse.record(body);
  const workflow = Parse.str(b.workflow, "workflow");
  const { enabled } = b;
  if (typeof enabled !== "boolean")
    return Parse.contract("enabled must be a boolean");
  return { workflow, enabled };
}

/** POST /ci/workflows/dispatches' body: a workflow, a ref, and inputs of strings, numbers or booleans. */
function parseWorkflowDispatch(body: unknown): Ci.WorkflowDispatchAsk {
  const b = Parse.record(body);
  const workflow = Parse.str(b.workflow, "workflow");
  if (workflow === "") Parse.contract("workflow is required");
  const ref = typeof b.ref === "string" ? b.ref : "";
  if (ref === "") throw invalid("ref is required");
  const raw: unknown = b.inputs ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalid("inputs must be an object");
  const inputs: { [key: string]: string | number | boolean } = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      typeof v !== "string" &&
      typeof v !== "number" &&
      typeof v !== "boolean"
    )
      throw invalid("input " + k + " must be a string, a number or a boolean");
    inputs[k] = v;
  }
  return { workflow, ref, inputs };
}

/** POST /ci/checks' and PATCH /ci/checks/:id's body. Unknown fields are ignored. */
/** A live part's number: 0, 1, 2, … as written (no leading zero), else 400. */
function partSeq(raw: string): number {
  if (!/^(?:0|[1-9]\d{0,5})$/.test(raw))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "seq must be a part number: 0 or more",
    });
  return Number(raw);
}

function parseCheckWrite(body: unknown): Ci.CheckWrite {
  const b = Parse.record(body);
  const o = b["output"];
  const out = o === undefined ? undefined : Parse.record(o);
  return {
    name: Parse.optStr(b["name"], "name"),
    headOid: Parse.optStr(b["headOid"], "headOid"),
    status: Parse.optOneOf(STATUSES, b["status"], "status"),
    conclusion: Parse.optOneOf(CONCLUSIONS, b["conclusion"], "conclusion"),
    detailsUrl: Parse.optStr(b["detailsUrl"], "detailsUrl"),
    externalId: Parse.optStr(b["externalId"], "externalId"),
    startedAt: optMillis(b["startedAt"], "startedAt"),
    completedAt: optMillis(b["completedAt"], "completedAt"),
    output:
      out === undefined
        ? undefined
        : {
            title: Parse.optStr(out["title"], "output.title"),
            summary: Parse.optStr(out["summary"], "output.summary"),
            text: Parse.optStr(out["text"], "output.text"),
            annotations: CiOps.annotationsOf(out["annotations"]),
          },
  };
}

/** POST /ci/statuses/:oid's body. */
function parseStatusCreate(body: unknown): Ci.StatusCreate {
  const b = Parse.record(body);
  return {
    state: Parse.oneOf(STATES, b["state"], "state"),
    context: Parse.optStr(b["context"], "context"),
    description: Parse.optStr(b["description"], "description"),
    targetUrl: Parse.optStr(b["targetUrl"], "targetUrl"),
  };
}

const ORDERS: readonly ("name" | "state")[] = ["name", "state"];
/** GitHub's `filter` on a suite's check runs: the newest per name (its default), or all. */
const FILTERS: readonly ("latest" | "all")[] = ["latest", "all"];

/** A state-ordered page's cursor, `rank:name` as pageOf wrote it. */
function stateCursor(cursor: string): { rank: number; name: string } {
  const m = /^([0-2]):(.*)$/s.exec(cursor);
  if (m === null) return Parse.contract("cursor must be rank:name");
  return { rank: Number(m[1]), name: m[2] ?? "" };
}

/** A rollup's `cursor` (c:<name> or s:<context>, a page's `next`): null when absent, 400 for another. */
function rollupCursorOf(cursor: string | null): CiSql.RollupCursor | null {
  if (cursor === null || cursor === "") return null;
  return (
    CiSql.parseRollupCursor(cursor) ??
    Parse.contract("cursor must be c:<name> or s:<context>")
  );
}

/** GET /ci/states' `oids`: comma-separated commit ids, 1 to MAX_COMBINED, duplicates dropped. */
function parseOids(url: URL): Repo.Oid[] {
  const raw = url.searchParams.get("oids") ?? "";
  const oids = [...new Set(raw.split(",").filter((o) => o !== ""))];
  if (oids.length === 0 || oids.length > CiSql.MAX_COMBINED)
    return Parse.contract(
      "oids must name 1 to " + String(CiSql.MAX_COMBINED) + " commits",
    );
  return oids.map((o) => CiOps.oidOf(o, "oids"));
}

const RUN_STATUSES: readonly (Ci.Status | Ci.Conclusion)[] = [
  ...STATUSES,
  ...CONCLUSIONS,
];

/** GET /ci/runs' filters from the query; `workflow` from the path when it names one. */
function parseRunFilter(
  url: URL,
  workflowId: number | undefined,
): CiRunsSql.RunFilter {
  const text = (name: string): string | undefined => {
    const v = url.searchParams.get(name);
    return v === null || v === "" ? undefined : v;
  };
  const head = text("head");
  return {
    workflowId: workflowId ?? Parse.queryInt(url, "workflow"),
    headOid: head === undefined ? undefined : CiOps.oidOf(head, "head"),
    branch: text("branch"),
    event: text("event"),
    status: Parse.queryOneOf(url, "status", RUN_STATUSES),
    actorId: Parse.queryInt(url, "actor"),
  };
}

/** A runs page's cursor: the run it continues below, or null for the first page. */
const runCursor = (url: URL): number | null =>
  url.searchParams.get("cursor") === null
    ? null
    : (Parse.queryInt(url, "cursor") ?? null);

const notFoundAs = (what: string, id: number): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " " + String(id) + " not found",
  });
};

/** A page by name or context: the next starts after the last, when the page was full. */
function pageOf<T>(
  items: readonly T[],
  limit: number,
  key: (t: T) => string,
): Repo.Page<T> {
  const last = items.at(-1);
  return {
    items,
    next: items.length === limit && last !== undefined ? key(last) : null,
  };
}

async function writesHere(
  access: Repo.ContextAccess,
): Promise<boolean> {
  try {
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return false;
    throw e;
  }
}

/**
 * The dispatch `:id` this request acts for: its claims name it, and it is live, as main's
 * dispatchScope required. One that has ended (each run it registered completed more than
 * DISPATCH_GRACE_MS ago: the runner's last log uploads) is 403, so its claims stop working with its
 * work rather than at their exp hours later. One indexed read.
 */
function liveDispatch(
  access: Repo.ContextAccess,
  params: Readonly<Record<string, string>>,
  now: number,
): string {
  const id = Parse.param(params, "id");
  requireDispatchFor(openedOf(access), access.context.entity.repoId, id);
  const endedAt = CiDispatchSql.selectEndedAt(access.context.sql, {
    dispatchId: id,
  });
  if (endedAt !== null && endedAt < now - CiDispatchSql.DISPATCH_GRACE_MS)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "dispatch " + id + " has ended",
    });
  // Its runner is alive: ci/dispatch's sweep judges only a dispatch not heard from in a while.
  CiDispatchSql.markSeen(access.context.sql, { dispatchId: id }, now);
  return id;
}

/** The `:name` parameter, as the route matched it. */
function nameParam(params: Readonly<Record<string, string>>): string {
  const name = params.name;
  if (name === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return name;
}

/** An artifact upload call's body: {uploadId, size?}, else 400. */
function uploadBody(body: unknown): {
  uploadId: string;
  size: number | undefined;
} {
  const uploadId: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "uploadId")
      : undefined;
  const size: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "size")
      : undefined;
  if (typeof uploadId !== "string" || uploadId === "")
    return Parse.contract("uploadId is required");
  if (
    size !== undefined &&
    (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
  )
    return Parse.contract("size must be a byte count");
  return { uploadId, size };
}

async function routeCi(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(CI_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  switch (route.method + " " + route.path) {
    case "GET /ci/dispatches/:id/workflows": {
      const id = liveDispatch(access, params, now);
      return json(
        await CiDispatchOps.workflows(access.context, { dispatchId: id }),
      );
    }
    case "POST /ci/dispatches/:id/runs": {
      const id = liveDispatch(access, params, now);
      const reg = CiDispatchOps.parseRegister(await readBody(request));
      // A fork's pull: its runs wait for approval unless its author writes here (one Tenant call).
      const author = CiDispatchOps.forkAuthorOf(sql, repoId, {
        dispatchId: id,
      });
      const forkWaits = author !== null && !(await writesHere(access, author));
      const { made, trusted, registered } = CiDispatchOps.registerRun(
        access,
        { dispatchId: id },
        reg,
        forkWaits,
        now,
      );
      // Its secrets, opened for its runner alone: none for a fork's pull or a run that waits.
      const secrets =
        trusted && registered.cancelled !== true
          ? await CiSecretsOps.secretsForRun(access.context)
          : {};
      return json(
        Object.keys(secrets).length === 0
          ? registered
          : { ...registered, secrets },
        made ? 201 : 200,
      );
    }
    case "POST /ci/dispatches/:id/settled": {
      const id = liveDispatch(access, params, now);
      const keep = CiDispatchOps.parseSettled(await readBody(request));
      return json(
        CiDispatchOps.settle(access.context, { dispatchId: id }, keep),
      );
    }
    case "POST /ci/dispatches/:id/failed": {
      const id = liveDispatch(access, params, now);
      const report = CiDispatchOps.parseFailed(await readBody(request));
      return json(
        CiDispatchOps.fail(access.context, { dispatchId: id }, report, now),
      );
    }
    case "POST /ci/dispatches/:id/runs/:runId(\\d+)/concurrency":
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/concurrency": {
      const id = liveDispatch(access, params, now);
      const body = await readBody(request);
      const run = route.path.includes("/runs/");
      return json(
        CiConcurrencyOps.ask(
          access,
          { dispatchId: id },
          run ? "run" : "job",
          Parse.numberParam(params, run ? "runId" : "jobId"),
          run ? undefined : CiConcurrencyOps.parseGroup(groupOf(body)),
          now,
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)": {
      const id = liveDispatch(access, params, now);
      const jobId = Parse.numberParam(params, "jobId");
      const report = CiJobsOps.parseJobReport(await readBody(request));
      return json(
        await CiJobsOps.reportJob(
          access,
          { dispatchId: id },
          jobId,
          report,
          now,
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/log": {
      const id = liveDispatch(access, params, now);
      return json(
        await CiLogsOps.logUpload(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/log/parts/:seq(\\d+)": {
      const id = liveDispatch(access, params, now);
      return json(
        await CiLogsOps.logPartUpload(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          partSeq(Parse.param(params, "seq")),
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/log/stored": {
      const id = liveDispatch(access, params, now);
      const stored = CiLogsOps.parseLogStored(await readBody(request));
      return json(
        CiLogsOps.logStored(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          stored,
          now,
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts": {
      const id = liveDispatch(access, params, now);
      const start = CiArtifactsOps.parseArtifactStart(await readBody(request));
      return json(
        await CiArtifactsOps.startArtifact(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          start,
          now,
        ),
        201,
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload": {
      const id = liveDispatch(access, params, now);
      const { uploadId } = uploadBody(await readBody(request));
      return json(
        CiArtifactsOps.uploadStarted(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          Parse.numberParam(params, "artifactId"),
          uploadId,
          now,
        ),
      );
    }
    case "GET /ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload": {
      const id = liveDispatch(access, params, now);
      return json(
        CiArtifactsOps.openUpload(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          Parse.numberParam(params, "artifactId"),
          url.searchParams.get("uploadId") ?? "",
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/complete": {
      const id = liveDispatch(access, params, now);
      const done = uploadBody(await readBody(request));
      return json(
        CiArtifactsOps.completeArtifact(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          Parse.numberParam(params, "artifactId"),
          {
            uploadId: done.uploadId,
            size: done.size ?? Parse.contract("size is required"),
          },
          now,
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/abort": {
      const id = liveDispatch(access, params, now);
      const { uploadId } = uploadBody(await readBody(request));
      CiArtifactsOps.abortArtifact(
        access,
        { dispatchId: id },
        Parse.numberParam(params, "jobId"),
        Parse.numberParam(params, "artifactId"),
        uploadId,
        now,
      );
      return new Response(null, { status: 204 });
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/summary": {
      const id = liveDispatch(access, params, now);
      const body = await readBody(request);
      const bytes: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "bytes")
          : undefined;
      return json(
        CiArtifactsOps.summaryPut(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          typeof bytes === "number" ? bytes : -1,
          now,
        ),
      );
    }
    case "GET /ci/dispatches/:id/runs/:runId(\\d+)/artifacts": {
      const id = liveDispatch(access, params, now);
      return json(
        CiArtifactsOps.runnerArtifacts(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "runId"),
        ),
      );
    }
    case "GET /ci/dispatches/:id/artifacts/:artifactId(\\d+)/zip": {
      const id = liveDispatch(access, params, now);
      return json(
        CiArtifactsOps.runnerZip(
          access,
          { dispatchId: id },
          Parse.numberParam(params, "artifactId"),
        ),
      );
    }
    case "GET /ci/artifacts": {
      await allows(access, "actions:read");
      const run = Parse.queryInt(url, "run");
      const name = url.searchParams.get("name");
      const perPage = Math.min(
        Math.max(Parse.queryInt(url, "per_page") ?? 30, 1),
        100,
      );
      const page = Math.max(Parse.queryInt(url, "page") ?? 1, 1);
      return json(
        CiArtifactsOps.listArtifacts(
          access,
          {
            runId: run ?? undefined,
            name: name === null || name === "" ? undefined : name,
          },
          perPage,
          page,
        ),
      );
    }
    case "GET /ci/artifacts/:id(\\d+)": {
      await allows(access, "actions:read");
      return json(
        CiArtifactsOps.getArtifact(access, Parse.numberParam(params, "id")),
      );
    }
    case "GET /ci/artifacts/:id(\\d+)/zip": {
      await allows(access, "actions:read");
      return json(
        CiArtifactsOps.artifactZip(access, Parse.numberParam(params, "id")),
      );
    }
    case "DELETE /ci/artifacts/:id(\\d+)": {
      await can(access, "actions:write");
      CiArtifactsOps.deleteArtifact(
        access,
        Parse.numberParam(params, "id"),
        now,
      );
      return new Response(null, { status: 204 });
    }
    case "GET /ci/jobs/:id(\\d+)/summary": {
      await allows(access, "actions:read");
      return json(
        CiArtifactsOps.summaryPlan(access, Parse.numberParam(params, "id")),
      );
    }
    case "GET /ci/jobs/:id(\\d+)/log/plan": {
      await allows(access, "actions:read");
      return json(
        await CiLogsOps.downloadPlan(
          access,
          Parse.numberParam(params, "id"),
          now,
        ),
      );
    }
    case "GET /ci/jobs/:id(\\d+)/log/live": {
      await allows(access, "actions:read");
      return json(
        await CiLogsOps.liveLog(
          access,
          Parse.numberParam(params, "id"),
          Parse.queryInt(url, "after") ?? 0,
        ),
      );
    }
    case "GET /ci/jobs/:id(\\d+)/log": {
      await allows(access, "actions:read");
      return json(
        await CiLogsOps.readLog(
          access,
          Parse.numberParam(params, "id"),
          Parse.queryInt(url, "from") ?? 0,
          now,
        ),
      );
    }
    case "POST /ci/runs/:id(\\d+)/logs/claim":
    case "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/claim": {
      await allows(access, "actions:read");
      return json(
        await CiLogsOps.claimRunLogs(
          access,
          Parse.numberParam(params, "id"),
          params["attempt"] === undefined
            ? undefined
            : Parse.numberParam(params, "attempt"),
          now,
        ),
      );
    }
    case "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/built": {
      await allows(access, "actions:read");
      const settle = CiLogsOps.parseRunLogsSettle(
        await readBody(request),
        true,
      );
      return json(
        CiLogsOps.builtRunLogs(
          access,
          Parse.numberParam(params, "id"),
          Parse.numberParam(params, "attempt"),
          settle,
          now,
        ),
      );
    }
    case "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/release": {
      await allows(access, "actions:read");
      const settle = CiLogsOps.parseRunLogsSettle(
        await readBody(request),
        false,
      );
      CiLogsOps.releaseRunLogs(
        access,
        Parse.numberParam(params, "id"),
        Parse.numberParam(params, "attempt"),
        settle,
      );
      return new Response(null, { status: 204 });
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/lookup": {
      const id = liveDispatch(access, params, now);
      return json(
        CiCachesOps.lookup(
          access.context,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          await readBody(request),
          now,
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches": {
      const id = liveDispatch(access, params, now);
      return json(
        await CiCachesOps.reserve(
          access.context,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          await readBody(request),
          now,
        ),
        201,
      );
    }
    case "GET /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/:cacheId(\\d+)": {
      const id = liveDispatch(access, params, now);
      return json(
        CiCachesOps.download(
          access.context,
          { dispatchId: id },
          Parse.numberParam(params, "jobId"),
          Parse.numberParam(params, "cacheId"),
        ),
      );
    }
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/:cacheId(\\d+)/upload":
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/:cacheId(\\d+)/part":
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/:cacheId(\\d+)/complete":
    case "POST /ci/dispatches/:id/jobs/:jobId(\\d+)/caches/:cacheId(\\d+)/abort": {
      const id = liveDispatch(access, params, now);
      const ref = { dispatchId: id };
      const jobId = Parse.numberParam(params, "jobId");
      const cacheId = Parse.numberParam(params, "cacheId");
      const body = await readBody(request);
      const step = route.path.slice(route.path.lastIndexOf("/") + 1);
      if (step === "upload")
        return json(
          CiCachesOps.started(access.context, ref, jobId, cacheId, body),
        );
      if (step === "part")
        return json(
          CiCachesOps.part(access.context, ref, jobId, cacheId, body),
        );
      if (step === "complete")
        return json(
          CiCachesOps.complete(access.context, ref, jobId, cacheId, body, now),
        );
      return json(CiCachesOps.abort(access.context, ref, jobId, cacheId, now));
    }
    case "GET /ci/caches": {
      await allows(access, "actions:read");
      return json(
        CiCachesOps.list(
          access.context,
          url,
          Parse.queryLimit(url, MAX_PAGE),
          Parse.queryInt(url, "offset") ?? 0,
        ),
      );
    }
    case "DELETE /ci/caches": {
      await can(access, "actions:write");
      return json(
        CiCachesOps.remove(
          access.context,
          {
            key: url.searchParams.get("key") ?? "",
            ref: url.searchParams.get("ref") ?? "",
          },
          now,
        ),
      );
    }
    case "DELETE /ci/caches/:cacheId(\\d+)": {
      await can(access, "actions:write");
      return json(
        CiCachesOps.remove(
          access.context,
          { id: Parse.numberParam(params, "cacheId") },
          now,
        ),
      );
    }
    case "GET /ci/caches/usage": {
      await allows(access, "actions:read");
      return json(CiCachesOps.usage(access.context, now));
    }
    case "GET /ci/caches/policy": {
      await allows(access, "actions:read");
      return json(CiCachesOps.policy(access.context, undefined));
    }
    case "PUT /ci/caches/policy": {
      await can(access, "settings:write");
      return json(CiCachesOps.policy(access.context, await readBody(request)));
    }
    case "GET /ci/secrets/public-key": {
      await can(access, "secrets:write");
      return json(await CiSecretsOps.publicKey(access.context));
    }
    case "GET /ci/secrets": {
      await can(access, "secrets:write");
      return json(
        CiSecretsOps.listSecrets(
          access.context,
          Parse.queryLimit(url, MAX_PAGE),
          Parse.queryInt(url, "offset") ?? 0,
        ),
      );
    }
    case "GET /ci/secrets/:name": {
      await can(access, "secrets:write");
      return json(CiSecretsOps.getSecret(access.context, nameParam(params)));
    }
    case "PUT /ci/secrets/:name": {
      await can(access, "secrets:write");
      const put = CiSecretsOps.parseSecretPut(await readBody(request));
      const { created } = await CiSecretsOps.putSecret(
        access.context,
        nameParam(params),
        put,
        now,
      );
      return created ? json({}, 201) : new Response(null, { status: 204 });
    }
    case "DELETE /ci/secrets/:name": {
      await can(access, "secrets:write");
      CiSecretsOps.deleteSecret(access.context, nameParam(params));
      return new Response(null, { status: 204 });
    }
    case "GET /ci/variables": {
      await readsVariables(access);
      return json(
        CiSecretsOps.listVariables(
          access.context,
          Parse.queryLimit(url, MAX_PAGE),
          Parse.queryInt(url, "offset") ?? 0,
        ),
      );
    }
    case "POST /ci/variables": {
      await can(access, "variables:write");
      const write = CiSecretsOps.parseVariableWrite(
        await readBody(request),
        true,
      );
      CiSecretsOps.putVariable(access.context, undefined, write, now);
      return json({}, 201);
    }
    case "GET /ci/variables/:name": {
      await readsVariables(access);
      return json(CiSecretsOps.getVariable(access.context, nameParam(params)));
    }
    case "PATCH /ci/variables/:name": {
      await can(access, "variables:write");
      const write = CiSecretsOps.parseVariableWrite(
        await readBody(request),
        false,
      );
      CiSecretsOps.putVariable(access.context, nameParam(params), write, now);
      return new Response(null, { status: 204 });
    }
    case "DELETE /ci/variables/:name": {
      await can(access, "variables:write");
      CiSecretsOps.deleteVariable(access.context, nameParam(params));
      return new Response(null, { status: 204 });
    }
    case "GET /ci/retention": {
      await can(access, "members:admin");
      return json(CiRetentionOps.retention(access.context));
    }
    case "PUT /ci/retention": {
      await can(access, "members:admin");
      const set = CiRetentionOps.parseRetentionSet(await readBody(request));
      return json(CiRetentionOps.setRetention(access.context, set, now));
    }
    case "POST /ci/checks": {
      const write = parseCheckWrite(await readBody(request));
      const acting = await writerOrJob(access, "checks:write");
      return json(CiOps.createCheck(access, acting, write, now), 201);
    }
    case "GET /ci/suites/:id(\\d+)": {
      await allows(access, "checks:read");
      const id = Parse.numberParam(params, "id");
      const found = CiSql.selectSuite(sql, repoId, id);
      if (found === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "check suite " + String(id) + " not found",
        });
      return json(found);
    }
    case "GET /ci/suites/:id(\\d+)/checks": {
      await allows(access, "checks:read");
      const id = Parse.numberParam(params, "id");
      const suite =
        CiSql.selectSuite(sql, repoId, id) ?? notFoundAs("check suite", id);
      const latest = Parse.queryOneOf(url, "filter", FILTERS) !== "all";
      const limit = Parse.queryLimit(url, CiSql.MAX_SUITE_CHECKS_PAGE);
      const items = CiSql.selectSuiteChecks(
        sql,
        repoId,
        id,
        latest,
        Parse.queryAfter(url),
        limit,
        skipParam(url),
      );
      // The newest per name are the suite's own count; every check run, its count up to the cap.
      const page: Ci.SuiteChecks = {
        ...pageOf(items, limit, (c) => String(c.checkId)),
        total: latest ? suite.checks : CiSql.countSuiteChecks(sql, id),
      };
      return json(page);
    }
    case "GET /ci/commits/:oid/suites": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      return json(CiSql.selectCommitSuites(sql, repoId, oid));
    }
    case "GET /ci/checks/:id(\\d+)": {
      await allows(access, "checks:read");
      const id = Parse.numberParam(params, "id");
      const found = CiSql.selectCheck(sql, repoId, id);
      if (found === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "check run " + String(id) + " not found",
        });
      return json(found);
    }
    case "PATCH /ci/checks/:id(\\d+)": {
      const write = parseCheckWrite(await readBody(request));
      const acting = await writerOrJob(access, "checks:write");
      const id = Parse.numberParam(params, "id");
      return json(CiOps.updateCheck(access, acting, id, write, now));
    }
    case "GET /ci/checks/:id(\\d+)/annotations": {
      await allows(access, "checks:read");
      const id = Parse.numberParam(params, "id");
      const check =
        CiSql.selectCheck(sql, repoId, id) ?? notFoundAs("check run", id);
      if (check.annotationsExpiredAt !== null)
        throw new HttpError({
          status: 410,
          type: "expired",
          message: "check run " + String(id) + "'s annotations have expired",
        });
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const items = CiSql.selectAnnotations(
        sql,
        repoId,
        id,
        Parse.queryAfter(url),
        limit,
        skipParam(url),
      );
      const page: Ci.CheckAnnotations = {
        ...pageOf(items, limit, (a) => String(a.annotationId)),
        headOid: check.headOid,
        total: check.output.annotations,
        dropped: check.output.annotationsDropped,
      };
      return json(page);
    }
    case "GET /ci/commits/:oid/annotations": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      // A file as the writes stored it: without a leading ./ or /.
      const path = (url.searchParams.get("path") ?? "").replace(/^\.?\/+/, "");
      return json(
        CiSql.selectCommitAnnotations(
          sql,
          repoId,
          oid,
          path === "" ? undefined : path,
        ),
      );
    }
    case "GET /ci/commits/:oid/checks": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const cursor = url.searchParams.get("cursor");
      if (Parse.queryOneOf(url, "order", ORDERS) === "state") {
        const items = CiSql.selectChecksByState(
          sql,
          repoId,
          oid,
          cursor === null ? null : stateCursor(cursor),
          limit,
        );
        return json({
          ...pageOf(
            items,
            limit,
            (c) =>
              String(CiSql.checkRank(c.status, c.conclusion)) + ":" + c.name,
          ),
          total: CiSql.countChecksAt(sql, oid),
        });
      }
      const items = CiSql.selectChecksAt(
        sql,
        repoId,
        oid,
        cursor ?? "",
        limit,
        skipParam(url),
      );
      // The commit's count with the page, as GitHub's `total_count` answers it.
      return json({
        ...pageOf(items, limit, (c) => c.name),
        total: CiSql.countChecksAt(sql, oid),
      });
    }
    case "GET /ci/states": {
      await allows(access, "checks:read");
      return json(CiSql.commitStates(sql, parseOids(url)));
    }
    case "POST /ci/statuses/:oid": {
      const create = parseStatusCreate(await readBody(request));
      const acting = await writerOrJob(access, "checks:write");
      return json(
        CiOps.createStatus(
          access,
          acting,
          Parse.param(params, "oid"),
          create,
          now,
        ),
        201,
      );
    }
    case "GET /ci/commits/:oid/statuses": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const items = CiSql.selectStatusHistory(
        sql,
        repoId,
        oid,
        Parse.queryAfter(url),
        limit,
        skipParam(url),
      );
      return json(pageOf(items, limit, (s) => String(s.statusId)));
    }
    case "GET /ci/commits/:oid/rollup": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      return json(
        CiSql.selectRollup(
          sql,
          repoId,
          oid,
          rollupCursorOf(url.searchParams.get("cursor")),
          limit,
        ),
      );
    }
    case "GET /ci/commits/:oid/status": {
      await allows(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      return json(CiSql.combinedStatus(sql, repoId, oid));
    }
    case "GET /ci/workflows": {
      await allows(access, "actions:read");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const items = CiRunsSql.selectWorkflows(
        sql,
        repoId,
        Parse.queryAfter(url),
        limit,
        skipParam(url),
      );
      const page: Ci.WorkflowsPage = {
        ...pageOf(items, limit, (w) => String(w.workflowId)),
        total: CiRunsSql.countWorkflows(sql),
      };
      return json(page);
    }
    case "GET /ci/workflows/:id(\\d+)": {
      await allows(access, "actions:read");
      const id = Parse.numberParam(params, "id");
      return json(
        CiRunsSql.selectWorkflow(sql, repoId, id) ?? notFoundAs("workflow", id),
      );
    }
    case "GET /ci/workflows/:id(\\d+)/runs":
    case "GET /ci/runs": {
      await allows(access, "actions:read");
      const workflowId =
        route.path === "/ci/runs" ? undefined : Parse.numberParam(params, "id");
      if (
        workflowId !== undefined &&
        CiRunsSql.selectWorkflow(sql, repoId, workflowId) === undefined
      )
        notFoundAs("workflow", workflowId);
      const filter = parseRunFilter(url, workflowId);
      const page: Ci.RunsPage = {
        ...CiRunsSql.selectRuns(
          sql,
          repoId,
          filter,
          runCursor(url),
          Parse.queryLimit(url, MAX_PAGE),
          skipParam(url),
        ),
        total: CiRunsSql.runTotal(sql, filter),
      };
      return json(page);
    }
    case "GET /ci/runs/:id(\\d+)": {
      await allows(access, "actions:read");
      const id = Parse.numberParam(params, "id");
      return json(
        CiRunsSql.selectRun(sql, repoId, id) ?? notFoundAs("workflow run", id),
      );
    }
    case "GET /ci/runs/:id(\\d+)/jobs":
    case "GET /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/jobs": {
      await allows(access, "actions:read");
      const id = Parse.numberParam(params, "id");
      const run =
        CiRunsSql.selectRun(sql, repoId, id) ?? notFoundAs("workflow run", id);
      const attempt =
        params["attempt"] === undefined
          ? run.attempt
          : Parse.numberParam(params, "attempt");
      if (attempt > run.attempt) notFoundAs("attempt", attempt);
      const limit = Parse.queryLimit(url, CiRunsSql.MAX_JOBS_PAGE);
      const items = CiRunsSql.selectJobs(
        sql,
        repoId,
        id,
        attempt,
        Parse.queryAfter(url),
        limit,
        skipParam(url),
      );
      const page: Ci.JobsPage = {
        ...pageOf(items, limit, (j) => String(j.checkId)),
        total: CiRunsSql.countJobs(sql, id, attempt),
      };
      return json(page);
    }
    case "GET /ci/jobs/:id(\\d+)": {
      await allows(access, "actions:read");
      const id = Parse.numberParam(params, "id");
      return json(
        CiRunsSql.selectJob(sql, repoId, id) ?? notFoundAs("job", id),
      );
    }
    case "POST /ci/workflows/dispatches": {
      const ask = parseWorkflowDispatch(await readBody(request));
      const answer = await can(access, "actions:write");
      return json(CiControlOps.workflowDispatch(access, answer, ask, now), 201);
    }
    case "PUT /ci/workflows/enabled": {
      const ask = parseWorkflowEnable(await readBody(request));
      await can(access, "actions:write");
      return json(CiControlOps.enableWorkflow(access, ask, now));
    }
    case "POST /ci/runs/:id(\\d+)/rerun":
    case "POST /ci/runs/:id(\\d+)/rerun-failed-jobs": {
      const answer = await can(access, "actions:write");
      return json(
        CiControlOps.rerun(
          access,
          answer,
          Parse.numberParam(params, "id"),
          route.path.endsWith("/rerun") ? { kind: "all" } : { kind: "failed" },
          now,
        ),
        201,
      );
    }
    case "POST /ci/job/rate": {
      const ask = CiJobRateOps.parse(await readBody(request));
      return json(CiJobRateOps.charge(access, access.claims, ask, now));
    }
    case "POST /ci/jobs/:id(\\d+)/rerun": {
      const answer = await can(access, "actions:write");
      const jobId = Parse.numberParam(params, "id");
      const runId =
        CiRunsSql.selectJob(sql, repoId, jobId)?.runId ??
        notFoundAs("job", jobId);
      return json(
        CiControlOps.rerun(access, answer, runId, { kind: "job", jobId }, now),
        201,
      );
    }
    case "POST /ci/runs/:id(\\d+)/approve": {
      const answer = await can(access, "actions:write");
      // Approving runs a stranger's code, at any path.
      if (answer.paths.limited)
        throw new HttpError({
          status: 403,
          type: "forbidden",
          message:
            answer.subject.kind === "job"
              ? "a workflow's GITHUB_TOKEN can't approve a run: someone who can write the whole repository does"
              : "your writes are limited to some paths, so someone who can write the whole repository approves this run",
        });
      const acting = actingOf(access, answer);
      return json(
        CiControlOps.approve(
          access,
          acting,
          Parse.numberParam(params, "id"),
          now,
        ),
        201,
      );
    }
    case "POST /ci/runs/:id(\\d+)/cancel": {
      await can(access, "actions:write");
      return json(
        CiControlOps.cancel(access, Parse.numberParam(params, "id"), now),
        202,
      );
    }
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeCi, parseCheckWrite, parseStatusCreate };
