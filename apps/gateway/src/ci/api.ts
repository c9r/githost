// CI's part of the GitHub-shaped REST API (/api/v3; docs/api/ci.md, "Actions, checks and
// statuses"). Exported as `routes`, the shape platform's router (api/v3.ts) dispatches: it
// authorizes `action` with `can` before calling the handler.
//
// Subrequests per handler, after authorization: one Repo DO call, plus at most one runner call
// (dispatch, re-run, cancel; a failed re-run dispatch adds one DO call to undo), or one R2 get
// (a whole log), or at most LIVE_PAGE R2 gets (live log parts). Never a loop over data.

import {
  conditional,
  linkHeader,
  paging as v3paging,
  type V3Ctx,
} from "../api/v3";
import { param, queryParam } from "../api/param";
import { type Annotation, apiAnnotations } from "./annotations";
import { artifactRoutes } from "./artifacts";
import { cacheRoutes } from "./cache";
import { liveKey, logKey } from "./names";
import { cancelRun, SEND_IN_REQUEST_MS, trySend } from "./runner";
import { type ZipEntry, zipStream } from "./zip";
import {
  CHECK_CONCLUSIONS,
  type Dispatch,
  isErr,
  MAX_SECRET_BYTES,
  MAX_VARIABLE_BYTES,
  STATUS_STATES,
} from "./store";

export type CiAction =
  | "checks:read"
  | "checks:write"
  | "actions:read"
  | "actions:write"
  | "secrets:write"
  | "settings:write";

/** What CI's handlers read of the router's context (api/v3.ts). */
export type CiCtx = Pick<
  V3Ctx,
  "env" | "req" | "url" | "origin" | "params" | "subject" | "repo" | "key"
>;

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  pattern: string;
  action: CiAction;
  handler(ctx: CiCtx): Promise<Response>;
}

/** Live log parts read per request (one R2 get each). */
export const LIVE_PAGE = 6;
/** Jobs a run's log archive may hold (one R2 get each). */
export const LOG_ZIP_JOBS = 8;
const PER_PAGE = 30;
const MAX_PER_PAGE = 100;
/** Deepest offset a page may start at: lists are pages, not exports. */
const MAX_OFFSET = 10_000;
const DOCS = "https://docs.github.com/rest";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new ApiError(status, message);
};

export function errorResponse(status: number, message: string): Response {
  return new Response(
    JSON.stringify({
      message,
      documentation_url: DOCS,
      status: String(status),
    }),
    {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function jsonRes(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const full = (c: CiCtx) => `${c.params.owner}/${c.params.repo}`;
/** The repository's storage key (`r<id>`): CI's R2 prefix. The router sets it on every repository route. */
const rkey = (c: CiCtx): string => c.key ?? fail(404, "Not Found");

/** Characters a zip entry's name can't carry: path separators, Windows-reserved punctuation, control characters. */
const UNSAFE_ENTRY_CHARS = new RegExp(
  `[\\\\/:*?"<>|${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}]`,
  "g",
);

/** One Repo DO call; a CiError becomes the HTTP error. */
async function op<T>(
  c: CiCtx,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const v = await c.repo.ci(name, { repo: full(c), ...args });
  if (isErr(v)) fail(v.$error, v.message);
  return v as T;
}

type Paged = Record<string, unknown> & { total_count: number };

/**
 * A conditional list read in one Repo DO call: the DO answers at its CI version, and with
 * "not modified" (no body) when the caller's If-None-Match already names it. The tag is the v3
 * router's conditional() tag, so its 304 and this one agree; a 304 keeps the Link header.
 */
async function condPage(
  c: CiCtx,
  name: string,
  args: Record<string, unknown>,
  p: { limit: number; page: number },
  render = (body: Paged) => page(c, body, p),
): Promise<Response> {
  const $cond = {
    who: c.subject.login,
    url: `${c.url.pathname}${c.url.search}`,
    inm: c.req.headers.get("if-none-match"),
  };
  const v = await op<{
    $version: string;
    $notModified?: true | undefined;
    total_count?: number | undefined;
    $body?: Paged | undefined;
  }>(c, name, { ...args, $cond });
  const cond = await conditional(c, v.$version);
  if (v.$notModified === true && cond.notModified !== null) {
    const link = linkHeader(
      c.url,
      c.origin,
      { page: p.page, perPage: p.limit },
      false,
      Math.min(v.total_count ?? 0, MAX_OFFSET + p.limit),
    );
    if (link !== null) cond.notModified.headers.set("link", link);
    return cond.notModified;
  }
  // The DO's version moved between its check and ours (it can't here: one call), or the client
  // sent a tag for another URL: build the answer. $body is absent only on not-modified.
  const body = v.$body ?? (await op<Paged>(c, name, args));
  const res = render(body);
  for (const [k, val] of Object.entries(cond.headers)) res.headers.set(k, val);
  return res;
}

function idParam(c: CiCtx, k: string): number {
  const n = Number(c.params[k]);
  return Number.isSafeInteger(n) && n > 0 ? n : fail(404, "Not Found");
}

/** GitHub's `per_page` and `page`. */
function paging(c: CiCtx) {
  const { page: pg, perPage } = v3paging(c.url, PER_PAGE);
  const limit = Math.min(perPage, MAX_PER_PAGE);
  const offset = (pg - 1) * limit;
  if (offset > MAX_OFFSET)
    fail(
      422,
      `page too deep: at most ${MAX_OFFSET} results are listed; narrow the query`,
    );
  return { limit, offset, page: pg };
}

/** A list response with GitHub's Link header (the router's: prev, next, last, first, at the public origin). */
function page(
  c: CiCtx,
  body: Record<string, unknown> & { total_count: number },
  p: { limit: number; page: number },
): Response {
  const link = linkHeader(
    c.url,
    c.origin,
    { page: p.page, perPage: p.limit },
    false,
    Math.min(body.total_count, MAX_OFFSET + p.limit),
  );
  return jsonRes(body, 200, link !== null ? { link } : {});
}

async function body(c: CiCtx): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.length > 1 << 20) fail(413, "body too large");
  if (text.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return fail(400, "Problems parsing JSON");
}

/** A request's optional string: undefined when absent or null. */
const optString = (
  v: unknown,
  field: string,
  max: number,
): string | undefined =>
  v === undefined || v === null
    ? undefined
    : typeof v === "string" && v.length <= max
      ? v
      : fail(422, `${field} must be a string of at most ${max} characters`);
/** GitHub's cap on a check run's output.summary and output.text, and its 422 when it's passed. */
export const MAX_OUTPUT_TEXT = 65_535;
const outputText = (v: unknown, field: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return fail(422, `${field} must be a string`);
  if (v.length > MAX_OUTPUT_TEXT)
    fail(
      422,
      `Invalid request.\n\nOnly ${MAX_OUTPUT_TEXT} characters are allowed; ${v.length} were supplied.`,
    );
  return v;
};
const optTime = (v: unknown, field: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t)
    ? t
    : fail(422, `${field} must be an ISO 8601 timestamp`);
};

/**
 * Hand a dispatch to the runner and record how it went: taken, or pending for the Repo DO's
 * alarm to retry (a runner still starting, or down). Either way the run is queued; the caller
 * answers as GitHub does. Subrequests: the runner 1, the Repo DO 1.
 */
async function send(c: CiCtx, d: Dispatch): Promise<void> {
  // The repository has its most dispatches in flight: this one waits for the alarm (one call).
  if (d.held !== undefined) {
    await op(c, "dispatchFailed", { id: d.dispatchId, error: d.held });
    return;
  }
  const error = await trySend(c.env, d, SEND_IN_REQUEST_MS);
  if (error !== undefined && typeof error === "object")
    await op(c, "dispatchRefused", {
      id: d.dispatchId,
      message: error.refused,
      title: error.title,
      context: error.context,
    });
  else if (error === undefined)
    await op(c, "dispatchSent", { id: d.dispatchId });
  else await op(c, "dispatchFailed", { id: d.dispatchId, error });
}

// ---- actions: runs, jobs, logs, workflows ----

async function listRuns(c: CiCtx, workflow?: string): Promise<Response> {
  const q = c.url.searchParams;
  const p = paging(c);
  const filter: Record<string, string> = {};
  for (const k of ["actor", "branch", "event", "status", "head_sha"]) {
    const v = queryParam(q, k);
    if (v !== undefined) filter[k] = v;
  }
  if (workflow !== undefined) filter.workflow = workflow;
  return condPage(
    c,
    "listRuns",
    { filter, limit: p.limit, offset: p.offset },
    p,
  );
}

async function runJobs(
  c: CiCtx,
  attempt: number | undefined,
): Promise<Response> {
  const p = paging(c);
  const filter = c.url.searchParams.get("filter") ?? "latest";
  if (filter !== "latest" && filter !== "all")
    fail(422, "filter must be latest or all");
  return condPage(
    c,
    "runJobs",
    {
      id: idParam(c, "run_id"),
      all: filter === "all",
      attempt,
      limit: p.limit,
      offset: p.offset,
    },
    p,
  );
}

interface LogInfo {
  job: number;
  status: string;
  parts: number;
  stored: boolean;
  /** Past the repository's log retention (ci/retention.ts): deleted. */
  expired: boolean;
  days: number;
}

/** 410 for a log past its retention: it's gone, and the answer says so (docs/selfhost/retention.md). */
const logExpired = (days: number): never =>
  fail(
    410,
    `This job's log has expired: this repository keeps logs ${days} days after a job completes.`,
  );

/** Live parts [from, from + LIVE_PAGE), concatenated; missing parts (a failed put) are skipped. */
async function liveText(
  c: CiCtx,
  info: LogInfo,
  from: number,
): Promise<{ text: string; next: number }> {
  const to = Math.min(info.parts, from + LIVE_PAGE);
  const seqs = [];
  for (let s = from; s < to; s++) seqs.push(s);
  const objs = await Promise.all(
    seqs.map((s) => c.env.packs.get(liveKey(rkey(c), info.job, s))),
  );
  const texts = await Promise.all(
    objs.map((o) => (o !== null ? o.text() : Promise.resolve(""))),
  );
  return { text: texts.join(""), next: Math.max(from, to) };
}

/** A suffix range's length (`bytes=-N`, N ≥ 1), or undefined for none or any other form (served whole). */
export function suffixRange(h: string | null): number | undefined {
  const m = /^bytes=-(\d{1,15})$/.exec(h?.trim() ?? "");
  const n = m !== null ? Number(m[1]) : 0;
  return n >= 1 ? n : undefined;
}

async function jobLogs(c: CiCtx): Promise<Response> {
  const id = idParam(c, "job_id");
  const info = await op<LogInfo>(c, "logInfo", { id });
  if (info.expired) logExpired(info.days);
  if (info.stored) {
    // `Range: bytes=-N`: the log's last N bytes (the job page reads a bounded tail, not the whole).
    const tail = suffixRange(c.req.headers.get("range"));
    const obj = await c.env.packs.get(
      logKey(rkey(c), info.job),
      tail !== undefined ? { range: { suffix: tail } } : {},
    );
    if (obj !== null) {
      const headers = new Headers({
        "content-type": "text/plain; charset=utf-8",
        "accept-ranges": "bytes",
        "x-githost-log-complete": "true",
      });
      if (tail === undefined || tail >= obj.size) {
        headers.set("content-length", String(obj.size));
        return new Response(obj.body, { headers });
      }
      const from = obj.size - tail;
      headers.set("content-length", String(tail));
      headers.set("content-range", `bytes ${from}-${obj.size - 1}/${obj.size}`);
      return new Response(obj.body, { status: 206, headers });
    }
  }
  // Not whole yet: the first page of live parts, and where to read on.
  const { text, next } = await liveText(c, info, 0);
  const more = new URL(`${c.url.pathname}/live`, c.origin);
  more.searchParams.set("after", String(next));
  return new Response(text, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-githost-log-complete": "false",
      link: `<${more.href}>; rel="next"`,
    },
  });
}

/** Ours: read a running job's log as it grows, a bounded page at a time. */
async function jobLogsLive(c: CiCtx): Promise<Response> {
  const id = idParam(c, "job_id");
  const a = c.url.searchParams.get("after");
  const after = a === null ? 0 : Number(a);
  if (!Number.isSafeInteger(after) || after < 0)
    fail(422, "after must be a part number");
  const info = await op<LogInfo>(c, "logInfo", { id });
  if (info.expired) logExpired(info.days);
  const { text, next } = await liveText(c, info, after);
  return jsonRes({
    job_id: id,
    status: info.status,
    complete: info.stored && next >= info.parts,
    parts: info.parts,
    next,
    text,
  });
}

async function rerun(c: CiCtx, failedOnly: boolean): Promise<Response> {
  const id = idParam(c, "run_id");
  const r = await op<{ dispatch: Dispatch }>(c, "rerun", {
    id,
    failedOnly,
    actor: c.subject,
  });
  await send(c, r.dispatch);
  return jsonRes({}, 201);
}

/** `POST actions/runs/{id}/approve`: a fork's run waiting for approval runs (writers only: actions:write). */
async function approve(c: CiCtx): Promise<Response> {
  const r = await op<{ dispatch: Dispatch }>(c, "approve", {
    id: idParam(c, "run_id"),
    actor: c.subject,
  });
  await send(c, r.dispatch);
  return jsonRes({}, 201);
}

async function cancel(c: CiCtx): Promise<Response> {
  const r = await op<{ dispatchId: string; runId: number; pending: boolean }>(
    c,
    "cancel",
    { id: idParam(c, "run_id") },
  );
  // A run no runner took has ended already; one that's running stops on the runner.
  if (!r.pending) await cancelRun(c.env, r.dispatchId, r.runId);
  return jsonRes({}, 202);
}

async function workflowDispatch(c: CiCtx): Promise<Response> {
  const v = await body(c);
  const ref =
    typeof v.ref === "string" && v.ref !== ""
      ? v.ref
      : fail(422, "ref is required");
  const inputs: unknown = v.inputs ?? {};
  if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs))
    return fail(422, "inputs must be an object");
  if (Object.keys(inputs).length > 25) fail(422, "at most 25 inputs");
  if (JSON.stringify(inputs).length > 65_535) fail(422, "inputs too large");
  const d = await op<Dispatch>(c, "workflowDispatch", {
    workflow: c.params.workflow_id,
    ref,
    inputs,
    actor: c.subject,
  });
  await send(c, d);
  return new Response(null, { status: 204 });
}

/**
 * A run's logs as a ZIP, one `<n>_<job>.txt` per job of the latest attempt: GitHub's
 * `actions/runs/{id}/logs` (GitHub redirects to the archive; we stream it). Bounded: one DO
 * call and one R2 get per job, so runs with more than LOG_ZIP_JOBS jobs are refused (422) and
 * their logs are read per job. Jobs without a whole log yet are left out.
 */
async function runLogs(c: CiCtx): Promise<Response> {
  const id = idParam(c, "run_id");
  const r = await op<{
    run_number: number;
    attempt: number;
    jobs: {
      id: number;
      name: string;
      log_job: number;
      stored: boolean;
      expired: boolean;
    }[];
  }>(c, "runLogs", {
    id,
    max: LOG_ZIP_JOBS,
  });
  const jobs = r.jobs.filter((j) => j.stored && !j.expired);
  if (jobs.length === 0 && r.jobs.some((j) => j.expired))
    fail(410, "This run's logs have expired: see /docs/selfhost/retention.");
  if (jobs.length === 0)
    fail(
      404,
      "no job of this run has a complete log yet; read live logs at actions/jobs/{id}/logs/live",
    );
  const found = await Promise.all(
    jobs.map(async (j) => ({
      j,
      o: await c.env.packs.get(logKey(rkey(c), j.log_job)),
    })),
  );
  const entries: ZipEntry[] = [];
  found.forEach(({ j, o }, i) => {
    if (o !== null)
      entries.push({
        name: `${i + 1}_${j.name.replace(UNSAFE_ENTRY_CHARS, "_")}.txt`,
        size: o.size,
        body: o.body,
      });
  });
  return new Response(zipStream(entries), {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="logs_${id}_${r.attempt}.zip"`,
    },
  });
}

// ---- secrets (values go in, never out) ----

function secretName(c: CiCtx): string {
  const n = param(c, "secret_name").toUpperCase();
  if (!/^[A-Z_][A-Z0-9_]*$/.test(n) || n.length > 255)
    fail(
      422,
      "secret names are letters, digits and underscores, not starting with a digit",
    );
  if (n.startsWith("GITHUB_"))
    fail(422, "secret names must not start with GITHUB_");
  return n;
}

async function putSecret(c: CiCtx): Promise<Response> {
  const name = secretName(c);
  const v = await body(c);
  let args: Record<string, unknown>;
  if (v.encrypted_value !== undefined) {
    // GitHub's way (`gh secret set`): sealed to actions/secrets/public-key; opened in the DO.
    if (typeof v.encrypted_value !== "string" || typeof v.key_id !== "string")
      fail(422, "encrypted_value and key_id must be strings");
    if ((v.encrypted_value as string).length > (MAX_SECRET_BYTES * 4) / 3 + 128)
      fail(422, `a secret is at most ${MAX_SECRET_BYTES} bytes`);
    args = { name, encrypted: v.encrypted_value, keyId: v.key_id };
  } else {
    // Ours: the plain value, over HTTPS.
    const value =
      typeof v.value === "string"
        ? v.value
        : fail(422, "send encrypted_value and key_id, or value (a string)");
    if (new TextEncoder().encode(value).length > MAX_SECRET_BYTES)
      fail(422, `a secret is at most ${MAX_SECRET_BYTES} bytes`);
    args = { name, value };
  }
  const r = await op<{ created: boolean }>(c, "putSecret", args);
  return r.created ? jsonRes({}, 201) : new Response(null, { status: 204 });
}

// ---- configuration variables (readable by readers, not masked: not for secrets) ----

function variableName(raw: unknown): string {
  const n =
    typeof raw === "string" ? raw.toUpperCase() : fail(422, "name is required");
  if (!/^[A-Z_][A-Z0-9_]*$/.test(n) || n.length > 255)
    fail(
      422,
      "variable names are letters, digits and underscores, not starting with a digit",
    );
  if (n.startsWith("GITHUB_"))
    fail(422, "variable names must not start with GITHUB_");
  return n;
}
function variableValue(raw: unknown): string {
  const v =
    typeof raw === "string" ? raw : fail(422, "value is required (a string)");
  if (new TextEncoder().encode(v).length > MAX_VARIABLE_BYTES)
    fail(422, `a variable is at most ${MAX_VARIABLE_BYTES} bytes`);
  return v;
}

async function createVariable(c: CiCtx): Promise<Response> {
  const v = await body(c);
  await op(c, "putVariable", {
    name: variableName(v.name),
    value: variableValue(v.value),
    create: true,
  });
  return jsonRes({}, 201);
}

async function updateVariable(c: CiCtx): Promise<Response> {
  const v = await body(c);
  const name = variableName(c.params.name);
  await op(c, "putVariable", {
    name,
    ...(v.value !== undefined ? { value: variableValue(v.value) } : {}),
    ...(v.name !== undefined ? { rename: variableName(v.name) } : {}),
  });
  return new Response(null, { status: 204 });
}

// ---- checks and statuses ----

/**
 * A check run's fields as a request spelled them: absent (or null, where null means no value) is
 * undefined. `details_url` and `external_id` keep null, which clears the column on an update.
 */
type CheckFields = {
  name?: string | undefined;
  status?: string | undefined;
  conclusion?: string | undefined;
  started_at?: number | undefined;
  completed_at?: number | undefined;
  details_url?: string | null | undefined;
  external_id?: string | null | undefined;
  output?: string | undefined;
  annotations?: Annotation[] | undefined;
};

const CHECK_STATUSES = ["queued", "in_progress", "completed"];

function checkFields(v: Record<string, unknown>, creating: boolean) {
  const out: CheckFields = {};
  if (creating || v.name !== undefined)
    out.name =
      typeof v.name === "string" && v.name.length > 0 && v.name.length <= 255
        ? v.name
        : fail(422, "name is required (1..255 characters)");
  if (v.status !== undefined)
    out.status =
      typeof v.status === "string" && CHECK_STATUSES.includes(v.status)
        ? v.status
        : fail(422, "status must be queued, in_progress or completed");
  if (v.conclusion !== undefined && v.conclusion !== null) {
    out.conclusion =
      typeof v.conclusion === "string" &&
      (CHECK_CONCLUSIONS as readonly string[]).includes(v.conclusion)
        ? v.conclusion
        : fail(
            422,
            `conclusion must be one of ${CHECK_CONCLUSIONS.join(", ")}`,
          );
    out.status = "completed";
  }
  if (out.status === "completed" && out.conclusion === undefined && creating)
    fail(422, "conclusion is required when status is completed");
  if (v.started_at !== undefined)
    out.started_at = optTime(v.started_at, "started_at");
  if (v.completed_at !== undefined)
    out.completed_at = optTime(v.completed_at, "completed_at");
  if (v.details_url !== undefined)
    out.details_url =
      v.details_url === null
        ? null
        : optString(v.details_url, "details_url", 2048);
  if (v.external_id !== undefined)
    out.external_id =
      v.external_id === null
        ? null
        : optString(v.external_id, "external_id", 255);
  if (v.output !== undefined && v.output !== null) {
    if (typeof v.output !== "object") fail(422, "output must be an object");
    const o = v.output as Record<string, unknown>;
    const title = optString(o.title, "output.title", 1024);
    const summary = outputText(o.summary, "output.summary");
    const text = outputText(o.text, "output.text");
    if (title === undefined || summary === undefined)
      fail(422, "output needs a title and a summary");
    out.output = JSON.stringify({ title, summary, text: text ?? null });
    // ≤ 50 per request, appended to those the check run has (ci/annotations.ts).
    const ann = apiAnnotations(o.annotations);
    if (typeof ann === "string") fail(422, ann);
    else if (ann.length > 0) out.annotations = ann;
  }
  return out;
}

/** The DO's patch (checkFields without the annotations) and the annotations to append. */
function splitAnnotations(f: CheckFields) {
  const { annotations, ...patch } = f;
  return { patch, annotations: annotations ?? [] };
}

/** GET check-runs/:id/annotations: GitHub's plain array, paged with a Link header. */
async function checkAnnotations(c: CiCtx): Promise<Response> {
  const p = paging(c);
  const v = await op<{ total_count: number; annotations: unknown[] }>(
    c,
    "listAnnotations",
    { id: idParam(c, "check_run_id"), limit: p.limit, offset: p.offset },
  );
  const link = linkHeader(
    c.url,
    c.origin,
    { page: p.page, perPage: p.limit },
    false,
    Math.min(v.total_count, MAX_OFFSET + p.limit),
  );
  return jsonRes(v.annotations, 200, link !== null ? { link } : {});
}

async function createCheck(c: CiCtx): Promise<Response> {
  const v = await body(c);
  const sha =
    typeof v.head_sha === "string" && /^[0-9a-f]{40}$/.test(v.head_sha)
      ? v.head_sha
      : fail(422, "head_sha must be a commit id");
  const f = checkFields(v, true);
  const check = {
    name: f.name,
    head_sha: sha,
    status: f.status ?? "queued",
    conclusion: f.conclusion,
    started_at: f.started_at,
    completed_at: f.completed_at,
    details_url: f.details_url ?? undefined,
    external_id: f.external_id ?? undefined,
    output: f.output,
  };
  return jsonRes(
    await op(c, "createCheck", {
      check,
      actor: c.subject,
      annotations: f.annotations ?? [],
    }),
    201,
  );
}

async function createStatus(c: CiCtx): Promise<Response> {
  const sha = param(c, "sha");
  if (!/^[0-9a-f]{40}$/.test(sha)) fail(422, "sha must be a full commit id");
  const v = await body(c);
  if (!(STATUS_STATES as readonly string[]).includes(v.state as string))
    fail(422, `state must be one of ${STATUS_STATES.join(", ")}`);
  const context = optString(v.context, "context", 255);
  const status = {
    state: v.state,
    target_url: optString(v.target_url, "target_url", 2048),
    description: optString(v.description, "description", 1024),
    context: context === undefined || context === "" ? "default" : context,
  };
  return jsonRes(
    await op(c, "createStatus", { sha, status, actor: c.subject }),
    201,
  );
}

function checkFilter(c: CiCtx) {
  const q = c.url.searchParams;
  const filter = q.get("filter") ?? "latest";
  if (filter !== "latest" && filter !== "all")
    fail(422, "filter must be latest or all");
  const status = queryParam(q, "status");
  if (status !== undefined && !CHECK_STATUSES.includes(status))
    fail(422, "status must be queued, in_progress or completed");
  // Ours: sort=state orders by state (failing, in progress, neutral, successful), then name.
  const sort = queryParam(q, "sort");
  if (sort !== undefined && sort !== "state") fail(422, "sort must be state");
  return {
    check_name: queryParam(q, "check_name"),
    status,
    latest: filter === "latest",
    byState: sort === "state",
  };
}

const R = "/repos/:owner/:repo";
const list =
  (name: string, extra: (c: CiCtx) => Record<string, unknown> = () => ({})) =>
  async (c: CiCtx) => {
    const p = paging(c);
    return page(
      c,
      await op(c, name, { ...extra(c), limit: p.limit, offset: p.offset }),
      p,
    );
  };
function shaList(c: CiCtx): { shas: string[] } {
  const shas = [
    ...new Set(
      c.url.searchParams
        .getAll("sha")
        .flatMap((v) => v.split(","))
        .filter(Boolean),
    ),
  ];
  if (shas.length > 100) fail(422, "at most 100 shas");
  if (shas.some((s) => !/^[0-9a-f]{40}$/.test(s)))
    fail(422, "sha must be full 40-character commit ids");
  return { shas };
}

/** A list read answered conditionally (condPage). */
const condList =
  (name: string, extra: (c: CiCtx) => Record<string, unknown> = () => ({})) =>
  async (c: CiCtx) => {
    const p = paging(c);
    return condPage(
      c,
      name,
      { ...extra(c), limit: p.limit, offset: p.offset },
      p,
    );
  };
const one =
  (name: string, extra: (c: CiCtx) => Record<string, unknown>) =>
  async (c: CiCtx) =>
    jsonRes(await op(c, name, extra(c)));
const ref = (c: CiCtx) => ({ ref: c.params.ref });

const table: Route[] = [
  // Actions
  {
    method: "GET",
    pattern: `${R}/actions/runs`,
    action: "actions:read",
    handler: (c) => listRuns(c),
  },
  {
    method: "GET",
    pattern: `${R}/actions/runs/:run_id`,
    action: "actions:read",
    handler: one("getRun", (c) => ({ id: idParam(c, "run_id") })),
  },
  {
    method: "GET",
    pattern: `${R}/actions/runs/:run_id/jobs`,
    action: "actions:read",
    handler: (c) => runJobs(c, undefined),
  },
  {
    method: "GET",
    pattern: `${R}/actions/runs/:run_id/attempts/:attempt/jobs`,
    action: "actions:read",
    handler: (c) => runJobs(c, idParam(c, "attempt")),
  },
  {
    method: "POST",
    pattern: `${R}/actions/runs/:run_id/approve`,
    action: "actions:write",
    handler: approve,
  },
  {
    method: "POST",
    pattern: `${R}/actions/runs/:run_id/rerun`,
    action: "actions:write",
    handler: (c) => rerun(c, false),
  },
  {
    method: "POST",
    pattern: `${R}/actions/runs/:run_id/rerun-failed-jobs`,
    action: "actions:write",
    handler: (c) => rerun(c, true),
  },
  {
    method: "POST",
    pattern: `${R}/actions/runs/:run_id/cancel`,
    action: "actions:write",
    handler: cancel,
  },
  {
    method: "GET",
    pattern: `${R}/actions/runs/:run_id/logs`,
    action: "actions:read",
    handler: runLogs,
  },
  {
    method: "GET",
    pattern: `${R}/actions/jobs/:job_id`,
    action: "actions:read",
    handler: one("getJob", (c) => ({ id: idParam(c, "job_id") })),
  },
  {
    method: "GET",
    pattern: `${R}/actions/jobs/:job_id/logs`,
    action: "actions:read",
    handler: jobLogs,
  },
  {
    method: "GET",
    pattern: `${R}/actions/jobs/:job_id/logs/live`,
    action: "actions:read",
    handler: jobLogsLive,
  },
  {
    method: "GET",
    pattern: `${R}/actions/workflows`,
    action: "actions:read",
    handler: list("listWorkflows"),
  },
  {
    method: "GET",
    pattern: `${R}/actions/workflows/:workflow_id`,
    action: "actions:read",
    handler: one("getWorkflow", (c) => ({ workflow: c.params.workflow_id })),
  },
  {
    method: "GET",
    pattern: `${R}/actions/workflows/:workflow_id/runs`,
    action: "actions:read",
    handler: (c) => listRuns(c, c.params.workflow_id),
  },
  {
    method: "POST",
    pattern: `${R}/actions/workflows/:workflow_id/dispatches`,
    action: "actions:write",
    handler: workflowDispatch,
  },
  // Variables: GitHub's REST shape; readers read them (they're for configuration, not secrets).
  {
    method: "GET",
    pattern: `${R}/actions/variables`,
    action: "actions:read",
    handler: list("listVariables"),
  },
  {
    method: "POST",
    pattern: `${R}/actions/variables`,
    action: "actions:write",
    handler: createVariable,
  },
  {
    method: "GET",
    pattern: `${R}/actions/variables/:name`,
    action: "actions:read",
    handler: one("getVariable", (c) => ({ name: variableName(c.params.name) })),
  },
  {
    method: "PATCH",
    pattern: `${R}/actions/variables/:name`,
    action: "actions:write",
    handler: updateVariable,
  },
  {
    method: "DELETE",
    pattern: `${R}/actions/variables/:name`,
    action: "actions:write",
    handler: async (c) => {
      const r = await op<{ deleted: boolean }>(c, "deleteVariable", {
        name: variableName(c.params.name),
      });
      return r.deleted
        ? new Response(null, { status: 204 })
        : fail(404, "Not Found");
    },
  },
  // Secrets: names and dates only, ever.
  {
    method: "GET",
    pattern: `${R}/actions/secrets`,
    action: "secrets:write",
    handler: list("listSecrets"),
  },
  {
    method: "GET",
    pattern: `${R}/actions/secrets/public-key`,
    action: "secrets:write",
    handler: one("publicKey", () => ({})),
  },
  {
    method: "GET",
    pattern: `${R}/actions/secrets/:secret_name`,
    action: "secrets:write",
    handler: one("getSecret", (c) => ({ name: secretName(c) })),
  },
  {
    method: "PUT",
    pattern: `${R}/actions/secrets/:secret_name`,
    action: "secrets:write",
    handler: putSecret,
  },
  {
    method: "DELETE",
    pattern: `${R}/actions/secrets/:secret_name`,
    action: "secrets:write",
    handler: async (c) => {
      const r = await op<{ deleted: boolean }>(c, "deleteSecret", {
        name: secretName(c),
      });
      return r.deleted
        ? new Response(null, { status: 204 })
        : fail(404, "Not Found");
    },
  },
  // Checks
  {
    method: "POST",
    pattern: `${R}/check-runs`,
    action: "checks:write",
    handler: createCheck,
  },
  {
    method: "GET",
    pattern: `${R}/check-runs/:check_run_id`,
    action: "checks:read",
    handler: one("getCheck", (c) => ({ id: idParam(c, "check_run_id") })),
  },
  {
    method: "PATCH",
    pattern: `${R}/check-runs/:check_run_id`,
    action: "checks:write",
    handler: async (c) =>
      jsonRes(
        await op(c, "updateCheck", {
          id: idParam(c, "check_run_id"),
          ...splitAnnotations(checkFields(await body(c), false)),
          actor: c.subject,
        }),
      ),
  },
  {
    method: "GET",
    pattern: `${R}/check-runs/:check_run_id/annotations`,
    action: "checks:read",
    handler: checkAnnotations,
  },
  // Ours: a commit's annotations, of its newest check run per name (the PR's Files tab).
  {
    method: "GET",
    pattern: `${R}/commits/:ref/check-annotations`,
    action: "checks:read",
    handler: list("annotationsForSha", (c) => ({
      ...ref(c),
      path: queryParam(c.url.searchParams, "path"),
    })),
  },
  {
    method: "GET",
    pattern: `${R}/commits/:ref/check-runs`,
    action: "checks:read",
    handler: condList("checksForRef", (c) => ({
      ...ref(c),
      filter: checkFilter(c),
    })),
  },
  {
    method: "GET",
    pattern: `${R}/commits/:ref/check-suites`,
    action: "checks:read",
    handler: condList("suitesForRef", ref),
  },
  {
    method: "GET",
    pattern: `${R}/check-suites/:check_suite_id`,
    action: "checks:read",
    handler: one("getSuite", (c) => ({ id: idParam(c, "check_suite_id") })),
  },
  {
    method: "GET",
    pattern: `${R}/check-suites/:check_suite_id/check-runs`,
    action: "checks:read",
    handler: list("checksForSuite", (c) => ({
      id: idParam(c, "check_suite_id"),
      filter: checkFilter(c),
    })),
  },
  // Commit statuses
  {
    method: "POST",
    pattern: `${R}/statuses/:sha`,
    action: "checks:write",
    handler: createStatus,
  },
  {
    method: "GET",
    pattern: `${R}/commits/:ref/statuses`,
    action: "checks:read",
    // GitHub answers a bare array here; the count is in our Link header's last page.
    handler: async (c) => {
      const p = paging(c);
      return condPage(
        c,
        "listStatuses",
        { ...ref(c), limit: p.limit, offset: p.offset },
        p,
        (r) => {
          const res = page(c, r, p);
          return new Response(JSON.stringify(r.statuses), res);
        },
      );
    },
  },
  {
    method: "GET",
    pattern: `${R}/commits/:ref/status`,
    action: "checks:read",
    handler: condList("combinedStatus", ref),
  },
  // Ours: one commit's checks rolled up over all of them (counts by state) and a page of its
  // contexts from ?offset= (check runs, then statuses), for GraphQL's statusCheckRollup.
  {
    method: "GET",
    pattern: `${R}/commits/:ref/rollup`,
    action: "checks:read",
    handler: (c) => {
      const { limit } = paging(c);
      const raw = c.url.searchParams.get("offset") ?? "0";
      const offset = /^\d{1,9}$/.test(raw)
        ? Number(raw)
        : fail(422, "offset must be a whole number");
      if (offset > MAX_OFFSET)
        fail(422, `offset too deep: at most ${MAX_OFFSET} contexts are listed`);
      return one("rollup", () => ({ ref: c.params.ref, limit, offset }))(c);
    },
  },
  // Ours: rolled-up check state of many commits at once (?sha=…&sha=…, at most 100), for lists.
  {
    method: "GET",
    pattern: `${R}/actions/commit-states`,
    action: "checks:read",
    handler: one("commitStates", shaList),
  },
  // Artifacts and job summaries (artifacts.ts)
  ...artifactRoutes({ op, idParam, paging, page, jsonRes, fail }, R),
  // Caches (cache.ts)
  ...cacheRoutes({ op, idParam, paging, page, jsonRes, fail }, R),
  // GitHub's artifact and log retention (ci/retention.ts, docs/selfhost/retention.md): 1..90 days.
  {
    method: "GET",
    pattern: `${R}/actions/permissions/artifact-and-log-retention`,
    action: "actions:read",
    handler: async (c) => jsonRes(await op(c, "logRetention")),
  },
  {
    method: "PUT",
    pattern: `${R}/actions/permissions/artifact-and-log-retention`,
    action: "settings:write",
    handler: async (c) => {
      const v = await body(c);
      await op(c, "setLogRetention", { days: v.days });
      return new Response(null, { status: 204 });
    },
  },
  // Ours: CI's events, until platform's outbox carries them to /repos/:o/:r/events and webhooks.
  {
    method: "GET",
    pattern: `${R}/actions/events`,
    action: "actions:read",
    handler: async (c) => {
      const a = Number(c.url.searchParams.get("after") ?? 0);
      const after =
        Number.isSafeInteger(a) && a >= 0
          ? a
          : fail(422, "after must be a sequence number");
      return jsonRes(await op(c, "events", { after, limit: MAX_PER_PAGE }));
    },
  },
];

/** Errors become GitHub's error JSON here, so any router can mount these handlers as they are. */
export const routes: Route[] = table.map((r) => ({
  ...r,
  handler: async (c: CiCtx) => {
    try {
      return await r.handler(c);
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e.status, e.message);
      throw e;
    }
  },
}));

/** Match `path` (after /api/v3) against a route pattern; params decoded. */
export function matchRoute(
  method: string,
  path: string,
):
  | { route: Route; params: Record<string, string> }
  | { allowed: string[] }
  | undefined {
  const segs = path.split("/");
  const allowed: string[] = [];
  for (const route of routes) {
    const ps = route.pattern.split("/");
    if (ps.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (const [i, p] of ps.entries()) {
      const seg = segs[i];
      if (seg === undefined) ok = false;
      else if (p.startsWith(":")) {
        if (seg === "") ok = false;
        else
          try {
            params[p.slice(1)] = decodeURIComponent(seg);
          } catch {
            ok = false;
          }
      } else ok = p === seg;
      if (!ok) break;
    }
    if (!ok) continue;
    if (
      route.method === method ||
      (method === "HEAD" && route.method === "GET")
    )
      return { route, params };
    allowed.push(route.method);
  }
  return allowed.length > 0 ? { allowed } : undefined;
}
