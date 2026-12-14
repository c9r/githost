// The runner's door into the gateway (contract: program repo projects/ci/PLAN.md). Behind
// `x-githost-secret`, checked by internal.ts before this is called: the runner's dispatch token
// (scope: that dispatch of that repository, ci/dispatchtoken.ts) or the gateway's own secret
// (scope null: tests). A scoped request reaches only its repository, and the Repo DO refuses
// any job, run or artifact outside its dispatch, or a dispatch that has ended. Each handler makes at most
// 3 subrequests (the contract allows 4), whatever the run's size:
//
//   GET  /internal/ci/git/<owner>/<name>/info/refs?service=git-upload-pack   Repo 1
//   POST /internal/ci/git/<owner>/<name>/git-upload-pack                     as a git fetch
//   GET  /internal/ci/workflows/<owner>/<name>/<sha>                          Repo 2 + engine 1
//   POST /internal/ci/runs                                                   Repo 1
//   POST /internal/ci/jobs/<owner>/<name>/<jobId>                            Repo 1
//   POST /internal/ci/logs/<owner>/<name>/<jobId>/<seq>   (≤ 1 MiB)          Repo 1 + R2 put 1
//   PUT  /internal/ci/logs/<owner>/<name>/<jobId>         (≤ 64 MiB)         Repo 2 + R2 put 1
//   /internal/ci/artifacts/..., /internal/ci/summaries/...                   artifacts.ts (≤ 3)
//   /internal/ci/caches/...                                                  cache.ts (≤ 3)
//   POST /internal/ci/concurrency/<owner>/<name>/(runs|jobs)/<id>            concurrency.ts (≤ 2)
//   (registering a run with `concurrency` may add 1: the runner's /cancel for the run it replaces)

import { cutText } from "../text-cut";
import { type Env, json, repoStub } from "../env";
import { infoRefs, uploadPack, wantsV2 } from "../git";
import { codeEngine } from "../code/engine";
import { parseRepo, repoRef } from "../accounts/names";
import { JOB_PERMISSIONS } from "../auth/jobtoken";
import { artifactInternal } from "./artifacts";
import { cacheInternal } from "./cache";
import { concurrencyInternal, notifyCancels, parseGroup } from "./concurrency";
import { liveKey, logKey, repoDoName, splitRepo, fullName } from "./names";
import {
  type CiError,
  isErr,
  MAX_JOBS,
  MAX_STEPS,
  RUN_CONCLUSIONS,
} from "./store";
import { type DispatchScope, scopeCovers, scopedCi } from "./dispatchtoken";

export const MAX_JSON = 1 << 20;
export const MAX_LOG_PART = 1 << 20;
export const MAX_LOG = 64 * 2 ** 20;

const bad = (status: number, error: string) => json({ error }, status);

/** Read at most `max` bytes of body, or undefined if it is longer. */
export async function readCapped(
  req: Request,
  max: number,
): Promise<Uint8Array | undefined> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (declared > max) return undefined;
  if (req.body === null) return new Uint8Array();
  // workers-types types a request body's chunks `any`; they are bytes.
  const reader =
    req.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) out.set(c, (o += c.byteLength) - c.byteLength);
  return out;
}

async function jsonBody(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  const b = await readCapped(req, MAX_JSON);
  if (b === undefined) return bad(413, `body exceeds ${MAX_JSON} bytes`);
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(b));
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return bad(400, "body must be a JSON object");
}

const out = (v: unknown, ok = 200) =>
  isErr(v) ? bad(v.$error, v.message) : json(v, ok);

const STATUSES = ["queued", "in_progress", "completed"];
const isTime = (v: unknown) =>
  v === undefined ||
  v === null ||
  (typeof v === "string" && Number.isFinite(Date.parse(v)));

/** A JSON object from outside, its fields still unchecked. */
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function validUpdate(v: Record<string, unknown>): string | undefined {
  if (!STATUSES.includes(v.status as string))
    return "status must be queued, in_progress or completed";
  if (
    v.conclusion !== undefined &&
    v.conclusion !== null &&
    !(RUN_CONCLUSIONS as readonly string[]).includes(v.conclusion as string)
  )
    return "bad conclusion";
  if (
    v.status === "completed" &&
    (v.conclusion === undefined || v.conclusion === null)
  )
    return "a completed job needs a conclusion";
  if (!isTime(v.startedAt) || !isTime(v.completedAt))
    return "times must be ISO 8601";
  const steps: unknown = v.steps ?? [];
  if (!Array.isArray(steps) || steps.length > MAX_STEPS)
    return `steps must be a list of at most ${MAX_STEPS}`;
  const list: unknown[] = steps;
  for (const s of list) {
    if (
      !isRecord(s) ||
      !Number.isInteger(s.number) ||
      typeof s.name !== "string" ||
      !STATUSES.includes(s.status as string)
    )
      return "bad step";
    if (!isTime(s.startedAt) || !isTime(s.completedAt))
      return "step times must be ISO 8601";
  }
  // ::error/::warning/::notice since the last report (the runner sends ≤ 50 at a time).
  if (
    v.annotations !== undefined &&
    (!Array.isArray(v.annotations) || v.annotations.length > 200)
  )
    return "annotations must be a list of at most 200";
  return undefined;
}

export async function ciInternal(
  req: Request,
  env: Env,
  url: URL,
  scope: DispatchScope,
): Promise<Response> {
  const path = url.pathname;
  const m = req.method;
  if (/^\/internal\/ci\/(artifacts|summaries)\//.test(path))
    return artifactInternal(req, env, url, scope);
  if (path.startsWith("/internal/ci/caches/"))
    return cacheInternal(req, env, url, scope);
  if (path.startsWith("/internal/ci/concurrency/"))
    return concurrencyInternal(req, env, url, scope);

  const g =
    /^\/internal\/ci\/git\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack)$/.exec(
      path,
    );
  if (g !== null) {
    const [, owner, name, op] = g;
    if (owner === undefined || name === undefined)
      return bad(404, "repository not found");
    const doName = repoDoName(
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
    if (doName === undefined || !scopeCovers(scope, doName))
      return bad(404, "repository not found");
    // The engine stores the repository under its id (r<id>); its Repo DO knows it.
    const part = await repoStub(env, doName).policy(null);
    if (part === null) return bad(404, "repository not found");
    const ref = repoRef(parseRepo(doName)!, part.id);
    // Read-only: the runner checks out; it never pushes through this door.
    if (op === "info/refs" && m === "GET") {
      if (url.searchParams.get("service") !== "git-upload-pack")
        return new Response("read-only: upload-pack only\n", { status: 403 });
      return infoRefs(env, ref, "git-upload-pack", wantsV2(req));
    }
    if (op === "git-upload-pack" && m === "POST")
      return uploadPack(env, ref, req);
    return bad(404, "not found");
  }

  // A commit's workflow files, read by the engine (its tree and blob reads, capped): the runner
  // asks before it fetches, so a push without workflows fetches nothing (LANDING #107).
  const w =
    /^\/internal\/ci\/workflows\/([^/]+)\/([^/]+)\/([0-9a-f]{40})$/.exec(path);
  if (w !== null && m === "GET") {
    const [, owner, name, commit] = w;
    if (owner === undefined || name === undefined || commit === undefined)
      return bad(404, "repository not found");
    const doName = repoDoName(
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
    if (doName === undefined || !scopeCovers(scope, doName))
      return bad(404, "repository not found");
    const stub = repoStub(env, doName);
    const part = await stub.policy(null);
    if (part === null) return bad(404, "repository not found");
    const ref = repoRef(parseRepo(doName)!, part.id);
    // The pack list, not state(): state() reads every ref (code-lead; as receivePack, #98).
    const packs = (await stub.packList()).map((p) => p.key);
    const res = await codeEngine(env, ref.key, "workflows", packs, { commit });
    if (!res.ok)
      return bad(res.status === 404 ? 404 : 502, `engine: ${res.status}`);
    return new Response(res.body, {
      headers: { "content-type": "application/json" },
    });
  }

  if (path === "/internal/ci/runs" && m === "POST") {
    const v = await jsonBody(req);
    if (v instanceof Response) return v;
    const r = typeof v.repo === "string" ? splitRepo(v.repo) : undefined;
    const doName = r !== undefined ? repoDoName(r.owner, r.name) : undefined;
    if (r === undefined || doName === undefined || !scopeCovers(scope, doName))
      return bad(404, "repository not found");
    if (scope !== undefined && v.dispatchId !== scope.d)
      return bad(403, "dispatchId isn't this token's dispatch");
    const given: unknown = v.jobs;
    if (!Array.isArray(given) || given.length === 0 || given.length > MAX_JOBS)
      return bad(400, `jobs must be a list of 1..${MAX_JOBS}`);
    const jobs: unknown[] = given;
    if (!jobs.every(isRecord))
      return bad(400, "each job needs a key, a name, and needs: [key]");
    for (const j of jobs)
      if (
        typeof j.key !== "string" ||
        typeof j.name !== "string" ||
        !(
          j.needs === undefined ||
          (Array.isArray(j.needs) &&
            j.needs.every((x) => typeof x === "string"))
        )
      )
        return bad(400, "each job needs a key, a name, and needs: [key]");
    for (const j of jobs) {
      const p = j.permissions;
      if (p === undefined || p === null) continue;
      if (
        typeof p !== "object" ||
        Array.isArray(p) ||
        Object.entries(p).some(
          ([k, l]) =>
            !(JOB_PERMISSIONS as readonly string[]).includes(k) ||
            (l !== "read" && l !== "write"),
        )
      )
        return bad(
          400,
          `a job's permissions map ${JOB_PERMISSIONS.join(", ")} to read or write`,
        );
    }
    for (const k of [
      "dispatchId",
      "workflowPath",
      "workflowName",
      "sha",
      "ref",
      "event",
      "actor",
    ])
      if (typeof v[k] !== "string" || v[k] === "")
        return bad(400, `${k} is required`);
    if (!/^[0-9a-f]{40}$/.test(v.sha as string))
      return bad(400, "sha must be a commit id");
    if (v.runId !== undefined && v.runId !== null && !Number.isInteger(v.runId))
      return bad(400, "runId must be an integer");
    if (
      v.title !== undefined &&
      v.title !== null &&
      typeof v.title !== "string"
    )
      return bad(400, "title must be a string");
    const concurrency = parseGroup(v.concurrency);
    if (typeof concurrency === "string") return bad(400, concurrency);
    const res = await scopedCi(env, doName, scope)(
      "register",
      {
        repo: fullName(r.owner, r.name),
        dispatchId: v.dispatchId,
        workflowPath: v.workflowPath,
        workflowName: v.workflowName,
        sha: v.sha,
        ref: v.ref,
        event: v.event,
        actor: v.actor,
        runId: v.runId ?? undefined,
        jobs: (
          jobs as {
            key: string;
            name: string;
            needs?: string[] | undefined;
            permissions?: Record<string, string> | null | undefined;
          }[]
        ).map((j) => ({
          key: j.key,
          name: j.name,
          needs: j.needs ?? [],
          permissions: j.permissions ?? undefined,
        })),
        concurrency,
        // An empty subject is none.
        title:
          typeof v.title === "string" && v.title !== ""
            ? cutText(v.title, 256)
            : undefined,
      },
      { register: true },
    );
    if (isErr(res)) return out(res);
    await notifyCancels(env, res);
    const { cancelRuns: _, ...rest } = res as Record<string, unknown>;
    // Where clients reach the host: the runner's github.server_url and GITHUB_API_URL.
    return json({ ...rest, serverUrl: env.PUBLIC_ORIGIN ?? url.origin }, 201);
  }

  const j =
    /^\/internal\/ci\/(jobs|logs)\/([^/]+)\/([^/]+)\/(\d+)(?:\/(\d+))?$/.exec(
      path,
    );
  if (j !== null) {
    const [, kind, owner, name, idStr, seqStr] = j;
    if (owner === undefined || name === undefined)
      return bad(404, "repository not found");
    const doName = repoDoName(
      decodeURIComponent(owner),
      decodeURIComponent(name),
    );
    if (doName === undefined || !scopeCovers(scope, doName))
      return bad(404, "repository not found");
    const full = fullName(decodeURIComponent(owner), decodeURIComponent(name));
    const id = Number(idStr);
    const ci = scopedCi(env, doName, scope);
    const $ = { job: id };

    if (kind === "jobs" && seqStr === undefined && m === "POST") {
      const v = await jsonBody(req);
      if (v instanceof Response) return v;
      const why = validUpdate(v);
      if (why !== undefined) return bad(400, why);
      // The runner may send null for what it has none of: none is absent here.
      const update = Object.fromEntries(
        Object.entries(v).filter(([, x]) => x !== null),
      );
      return out(await ci("jobUpdate", { repo: full, id, update }, $));
    }

    if (kind === "logs" && seqStr !== undefined && m === "POST") {
      const seq = Number(seqStr);
      const body = await readCapped(req, MAX_LOG_PART);
      if (body === undefined)
        return bad(413, `a log part is at most ${MAX_LOG_PART} bytes`);
      const res = (await ci("logStored", { repo: full, id, seq }, $)) as
        | { cancel: boolean; store: boolean; key: string }
        | CiError;
      if (isErr(res)) return out(res);
      if (res.store)
        await env.PACKS.put(liveKey(res.key, id, seq), body, {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
      return json({ cancel: res.cancel });
    }

    if (kind === "logs" && seqStr === undefined && m === "PUT") {
      const len = Number(req.headers.get("content-length"));
      if (req.body === null || !Number.isInteger(len) || len < 0)
        return bad(411, "a whole log needs a content-length");
      if (len > MAX_LOG)
        return bad(
          413,
          `a whole log is at most ${MAX_LOG} bytes; truncate it with a line saying so`,
        );
      const allowed = (await ci("logAllowed", { repo: full, id }, $)) as
        | { ok: boolean; cancel: boolean; key: string }
        | CiError;
      if (isErr(allowed)) return out(allowed);
      if (!allowed.ok) {
        await req.body.cancel();
        return json({ cancel: true });
      }
      await env.PACKS.put(logKey(allowed.key, id), req.body, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
      });
      const done = (await ci("logStored", { repo: full, id }, $)) as
        | { cancel: boolean; store: boolean; key: string }
        | CiError;
      if (isErr(done)) return out(done);
      return json({ cancel: done.cancel, store: done.store }, 201);
    }
  }
  return bad(404, "not found");
}
