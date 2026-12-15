import type { R2UploadedPart } from "@cloudflare/workers-types";
import { CI_UPLOAD_MS } from "../repo/uploads";
import type { Json } from "../json";
// Artifacts (actions/upload-artifact, actions/download-artifact) and job summaries
// (GITHUB_STEP_SUMMARY): the runner's door, the Repo DO's ops, and GitHub's artifacts API.
//
// An artifact is one zip in R2 at `ci/<r<id>>/artifacts/<id>.zip` (the repository's storage key, so
// a rename, transfer or delete-and-recreate never reuses it), written by an R2 multipart upload
// the runner drives a part at a time; its row in the Repo DO says which run, attempt and job made
// it, its name, size, digest and when it expires. A summary is one markdown object per job at
// `ci/<r<id>>/summaries/<jobId>`, at most 1 MiB, masked by the runner.
//
// The parts, complete and abort routes make no Repo DO call before touching R2, so they can't ask
// the DO for the key: create hands the runner an upload id that carries it,
// `<b64url(key)>.<b64url(r2 upload id)>.<mac>`, the mac (HMAC-SHA-256 under INTERNAL_SECRET) binding
// the key and upload id to this repository, artifact and job. The runner echoes it opaquely.
//
// Subrequests per request, whatever the artifact's size or the run's count of artifacts:
//
//   POST /internal/ci/artifacts/<o>/<n>/<jobId>                        Repo 1 + R2 1 (create upload)
//   PUT  /internal/ci/artifacts/<o>/<n>/<jobId>/<id>/parts/<k> (≤64 MiB)  R2 1 (upload part)
//   POST /internal/ci/artifacts/<o>/<n>/<jobId>/<id>/complete           R2 1 + Repo 1 + R2 ≤1 (delete replaced)
//   POST /internal/ci/artifacts/<o>/<n>/<jobId>/<id>/abort              R2 1 + Repo 1
//   GET  /internal/ci/artifacts/<o>/<n>/runs/<runId>                    Repo 1
//   GET  /internal/ci/artifacts/<o>/<n>/zip/<id>                        Repo 1 + R2 1 (get, streamed)
//   PUT  /internal/ci/summaries/<o>/<n>/<jobId>             (≤1 MiB)    Repo 1 + R2 1 (put)
//
// The API (after authorization): one Repo DO call, plus one R2 get (zip, summary) or one R2
// delete (DELETE). Expiry runs in the Repo DO's alarm: one R2 delete of at most EXPIRE_BATCH keys.

import type { Env } from "../env";
import { json, timingSafeEqual } from "../env";
import type { CiCtx, Route } from "./api";
import {
  internalSecret,
  type DispatchScope,
  type ScopeNames,
  scopeCovers,
  scopedCi,
} from "./dispatchtoken";
import { fullName, repoDoName } from "./names";
import { branchOf, iso, nodeId } from "./shape";
import * as PlansCi from "../plans/plans-ci";
import type { CiError, CiStore } from "./store";
import { retentionDays } from "./retention";

/** Bytes per uploaded part (the last may be shorter). R2 wants ≥ 5 MiB for all but the last. */
export const ARTIFACT_PART = 64 * 2 ** 20;
/** Largest artifact (the runner writes plain zip, no zip64). */
export const MAX_ARTIFACT = 4 * 2 ** 30 - ARTIFACT_PART;
/** Artifacts a run may hold (not counting deleted ones); keeps every list one bounded query. */
export const MAX_RUN_ARTIFACTS = 500;
export const DEFAULT_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 90;
export const MAX_SUMMARY = 1 << 20;
/** Expired artifacts removed per alarm (one R2 delete; R2 takes at most 1000 keys). */
const EXPIRE_BATCH = 100;
const DAY = 24 * 3600_000;

const err = (status: number, message: string): CiError => ({
  $error: status,
  message,
});
const isErr = (v: unknown): v is CiError =>
  v !== null && typeof v === "object" && "$error" in v;

export const artifactKey = (key: string, id: number) =>
  `ci/${key}/artifacts/${id}.zip`;
export const summaryKey = (key: string, jobId: number) =>
  `ci/${key}/summaries/${jobId}`;

// ---- upload ids that carry their R2 key (see the header) ----

const enc = new TextEncoder();
const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64url = (s: string): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
        c.charCodeAt(0),
      ),
    );
  } catch {
    return undefined;
  }
};
async function uploadMac(
  env: Env,
  key: string,
  uploadId: string,
  full: string,
  id: number,
  jobId: number,
): Promise<string> {
  // No secret, no MAC: one under the empty key is anyone's. Unreachable today (no dispatch token
  // is signed without the secret), and refused here too rather than relying on that.
  const secret = internalSecret(env);
  if (secret === undefined)
    throw new Error("artifact upload MAC: no INTERNAL_SECRET");
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msg = [
    "githost ci artifact upload",
    key,
    uploadId,
    full.toLowerCase(),
    id,
    jobId,
  ].join("\n");
  return b64url(
    new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg))),
  );
}
export async function sealUpload(
  env: Env,
  key: string,
  uploadId: string,
  full: string,
  id: number,
  jobId: number,
): Promise<string> {
  return `${b64url(enc.encode(key))}.${b64url(enc.encode(uploadId))}.${await uploadMac(env, key, uploadId, full, id, jobId)}`;
}
/** The key and R2 upload id an upload id carries, if its mac binds them to this repository, artifact and job. */
export async function openUpload(
  env: Env,
  token: string,
  full: string,
  id: number,
  jobId: number,
): Promise<{ key: string; uploadId: string } | undefined> {
  // Three non-empty parts, no more.
  const [, k, u, mac] = /^([^.]+)\.([^.]+)\.([^.]+)$/.exec(token) ?? [];
  if (k === undefined || u === undefined || mac === undefined) return undefined;
  const key = unb64url(k);
  const uploadId = unb64url(u);
  if (
    key === undefined ||
    uploadId === undefined ||
    !new RegExp(`^ci/r\\d+/artifacts/${id}\\.zip$`).test(key)
  )
    return undefined;
  return timingSafeEqual(
    mac,
    await uploadMac(env, key, uploadId, full, id, jobId),
  )
    ? { key, uploadId }
    : undefined;
}

/** GitHub's rule for artifact names (actions/toolkit's upload-artifact). */
export function validArtifactName(name: string): boolean {
  return (
    name.length > 0 && name.length <= 255 && !/["':<>|*?\\/\r\n]/.test(name)
  );
}

type ArtifactRow = {
  id: number;
  run_id: number;
  attempt: number;
  job_id: number;
  name: string;
  size: number;
  digest: string | null;
  status: "uploading" | "ready" | "expired" | "deleted" | "failed";
  overwrite: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
  /** Joined from the run. */
  sha: string;
  ref: string;
};

const SELECT = `SELECT a.*, r.sha AS sha, r.ref AS ref FROM ci_artifacts a JOIN ci_runs r ON r.id = a.run_id`;
/** What the API shows: finished artifacts, expired ones included (as GitHub lists them). */
const SHOWN = `a.status IN ('ready', 'expired')`;

function shape(s: CiStore, a: ArtifactRow) {
  const url = `${s.b.api}/actions/artifacts/${a.id}`;
  return {
    id: a.id,
    node_id: nodeId("Artifact", a.id),
    name: a.name,
    size_in_bytes: a.size,
    url,
    archive_download_url: `${url}/zip`,
    expired: a.status === "expired",
    digest: a.digest,
    created_at: iso(a.created_at),
    updated_at: iso(a.updated_at),
    expires_at: iso(a.expires_at),
    workflow_run: {
      id: a.run_id,
      repository_id: null,
      head_repository_id: null,
      head_branch: branchOf(a.ref),
      head_sha: a.sha,
    },
  };
}

// ---- the Repo DO's side ----

function row(s: CiStore, id: number): ArtifactRow | undefined {
  return s.sql.exec<ArtifactRow>(`${SELECT} WHERE a.id = ?`, id).toArray()[0];
}

/** May job `jobId` write now (its run's current attempt, not a re-run's copy)? */
function writable(
  s: CiStore,
  jobId: number,
): { runId: number; attempt: number } | CiError {
  const j = s.checkRow(jobId);
  if (j === undefined || j.kind !== "job") return err(404, "job not found");
  const r = s.runRow(j.run_id!)!;
  if (j.attempt !== r.attempt || j.log_job !== null)
    return err(409, "this job is not part of the run's current attempt");
  return { runId: r.id, attempt: r.attempt };
}

function create(
  s: CiStore,
  a: {
    jobId: number;
    name: string;
    size: number;
    digest: unknown;
    retentionDays: unknown;
    overwrite: boolean;
  },
  now: number,
) {
  const w = writable(s, a.jobId);
  if (isErr(w)) return w;
  if (!validArtifactName(a.name))
    return err(
      400,
      `artifact name ${JSON.stringify(a.name)} is not valid: 1..255 characters, none of " : < > | * ? \\ / or line breaks`,
    );
  if (!Number.isSafeInteger(a.size) || a.size <= 0 || a.size > MAX_ARTIFACT)
    return err(400, `an artifact is 1..${MAX_ARTIFACT} bytes`);
  const digest =
    typeof a.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(a.digest)
      ? a.digest
      : null;
  // The repository's artifact and log retention is the default and the most (as on GitHub).
  const most = retentionDays(s.sql);
  const rd =
    a.retentionDays === undefined ||
    a.retentionDays === null ||
    a.retentionDays === 0
      ? most
      : Number(a.retentionDays);
  if (!Number.isInteger(rd) || rd < 1)
    return err(400, `retention-days must be 1..${MAX_RETENTION_DAYS}`);
  const days = Math.min(rd, most);
  return s.storage.transactionSync(() => {
    const n = s.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ci_artifacts WHERE run_id = ? AND status IN ('uploading', 'ready')",
        w.runId,
      )
      .one().n;
    if (n >= MAX_RUN_ARTIFACTS)
      return err(409, `a run holds at most ${MAX_RUN_ARTIFACTS} artifacts`);
    const clash =
      s.sql
        .exec(
          "SELECT id FROM ci_artifacts WHERE run_id = ? AND attempt = ? AND name = ? AND status = 'ready' LIMIT 1",
          w.runId,
          w.attempt,
          a.name,
        )
        .toArray().length > 0;
    if (clash && !a.overwrite)
      return err(
        409,
        `an artifact named ${JSON.stringify(a.name)} already exists in this run; give it another name, or set overwrite: true to replace it`,
      );
    const id = s.sql
      .exec<{ id: number }>(
        `INSERT INTO ci_artifacts (run_id, attempt, job_id, name, size, digest, status, overwrite, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?) RETURNING id`,
        w.runId,
        w.attempt,
        a.jobId,
        a.name,
        a.size,
        digest,
        a.overwrite ? 1 : 0,
        now,
        now,
        now + days * DAY,
      )
      .one().id;
    s.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, w.runId);
    return {
      id,
      runId: w.runId,
      key: artifactKey(s.key, id),
      expiresAt: iso(now + days * DAY),
    };
  });
}

/** The upload completed in R2 (`size` bytes): ready it, and retire what it replaces (their R2 keys). */
function done(
  s: CiStore,
  id: number,
  jobId: number,
  size: number,
  now: number,
) {
  return s.storage.transactionSync(() => {
    const a = row(s, id);
    if (a === undefined || a.job_id !== jobId || a.status !== "uploading")
      return err(404, "no such upload");
    const fail = (status: number, why: string) => {
      s.sql.exec(
        "UPDATE ci_artifacts SET status = 'failed', updated_at = ? WHERE id = ?",
        now,
        id,
      );
      return err(status, why);
    };
    if (size !== a.size)
      return fail(
        400,
        `the artifact was declared as ${a.size} bytes, and ${size} arrived`,
      );
    const older = s.sql
      .exec<{ id: number; attempt: number }>(
        "SELECT id, attempt FROM ci_artifacts WHERE run_id = ? AND name = ? AND status = 'ready' AND id != ?",
        a.run_id,
        a.name,
        id,
      )
      .toArray();
    // Two jobs of one attempt raced to the same name: the first to finish keeps it.
    if (a.overwrite === 0 && older.some((o) => o.attempt === a.attempt))
      return fail(
        409,
        `an artifact named ${JSON.stringify(a.name)} already exists in this run; give it another name, or set overwrite: true to replace it`,
      );
    s.sql.exec(
      "UPDATE ci_artifacts SET status = 'ready', updated_at = ? WHERE id = ?",
      now,
      id,
    );
    const replaced = a.overwrite !== 0 ? older : [];
    for (const o of replaced)
      s.sql.exec(
        "UPDATE ci_artifacts SET status = 'deleted', updated_at = ? WHERE id = ?",
        now,
        o.id,
      );
    s.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, a.run_id);
    return { deleted: replaced.map((o) => artifactKey(s.key, o.id)) };
  });
}

function list(
  s: CiStore,
  f: { runId: number | undefined; name: string | undefined },
  limit: number,
  offset: number,
) {
  const where = [SHOWN];
  const args: unknown[] = [];
  if (f.runId !== undefined) {
    if (s.runRow(f.runId) === undefined)
      return err(404, "workflow run not found");
    where.push("a.run_id = ?");
    args.push(f.runId);
  }
  if (f.name !== undefined) {
    where.push("a.name = ?");
    args.push(f.name);
  }
  const w = ` WHERE ${where.join(" AND ")}`;
  const total = s.sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ci_artifacts a${w}`,
      ...args,
    )
    .one().n;
  const rows = s.sql
    .exec<ArtifactRow>(
      `${SELECT}${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    )
    .toArray();
  return { total_count: total, artifacts: rows.map((a) => shape(s, a)) };
}

/** Remove up to EXPIRE_BATCH expired artifacts (R2 first, so a failed delete leaves them listed; the caller re-arms). */
export async function expireArtifacts(
  s: CiStore,
  now: number,
): Promise<boolean> {
  const due = s.sql
    .exec<{ id: number; status: string }>(
      "SELECT id, status FROM ci_artifacts WHERE status IN ('uploading', 'ready') AND expires_at <= ? ORDER BY expires_at LIMIT ?",
      now,
      EXPIRE_BATCH,
    )
    .toArray();
  if (due.length === 0) return false;
  await s.env.packs.delete(due.map((a) => artifactKey(s.key, a.id)));
  for (const a of due)
    s.sql.exec(
      "UPDATE ci_artifacts SET status = ?, updated_at = ? WHERE id = ?",
      a.status === "ready" ? "expired" : "failed",
      now,
      a.id,
    );
  return due.length === EXPIRE_BATCH;
}

/** When the next artifact expires, for the watchdog's alarm. */
export function nextExpiry(s: CiStore): number | undefined {
  return (
    s.sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM ci_artifacts WHERE status IN ('uploading', 'ready')",
      )
      .one().t ?? undefined
  );
}

/** The Repo DO's artifact and summary ops (ciOp hands over the ones it doesn't know). */
export async function artifactOp(
  s: CiStore,
  op: string,
  args: Record<string, unknown>,
): Promise<Json> {
  const n = (k: string) => Number(args[k]);
  const now = Date.now();
  switch (op) {
    case "artifactCreate": {
      // Plans (M6): room in the owner's storage, before anything is reserved.
      const refused = await PlansCi.uploadRefusal(
        s.sql,
        s.env,
        n("size"),
        "artifact",
      );
      if (refused !== null) return err(403, refused);
      const out = create(
        s,
        {
          jobId: n("jobId"),
          name: typeof args.name === "string" ? args.name : "",
          size: n("size"),
          digest: args.digest,
          retentionDays: args.retentionDays,
          overwrite: args.overwrite === true,
        },
        now,
      );
      if (!isErr(out)) await s.armWatchdog();
      return out;
    }
    case "artifactDone":
      return done(s, n("id"), n("jobId"), n("size"), now);
    case "artifactAbort": {
      const a = row(s, n("id"));
      if (a === undefined || a.job_id !== n("jobId"))
        return err(404, "no such upload");
      if (a.status === "uploading")
        s.sql.exec(
          "UPDATE ci_artifacts SET status = 'failed', updated_at = ? WHERE id = ?",
          now,
          a.id,
        );
      return { ok: true };
    }
    case "artifactsForRun": {
      // The runner's view (download-artifact): per name, the newest ready artifact of any attempt.
      const rows = s.sql
        .exec<{
          id: number;
          name: string;
          size: number;
          digest: string | null;
        }>(
          `SELECT id, name, size, digest FROM ci_artifacts WHERE id IN
             (SELECT MAX(id) FROM ci_artifacts WHERE run_id = ? AND status = 'ready' GROUP BY name) ORDER BY id DESC`,
          n("runId"),
        )
        .toArray();
      return {
        artifacts: rows.map((a) => ({
          id: a.id,
          name: a.name,
          size: a.size,
          digest: a.digest ?? "",
        })),
      };
    }
    case "artifactZip": {
      const a = row(s, n("id"));
      if (a === undefined || !(a.status === "ready" || a.status === "expired"))
        return err(404, "Not Found");
      if (a.status === "expired") return err(410, "Artifact has expired");
      return {
        key: artifactKey(s.key, a.id),
        name: a.name,
        size: a.size,
        digest: a.digest,
      };
    }
    case "listArtifacts":
      return list(
        s,
        {
          runId: args.runId === undefined ? undefined : n("runId"),
          name:
            typeof args.name === "string" && args.name !== ""
              ? args.name
              : undefined,
        },
        n("limit"),
        n("offset"),
      );
    case "getArtifact": {
      const a = row(s, n("id"));
      return a !== undefined && (a.status === "ready" || a.status === "expired")
        ? shape(s, a)
        : err(404, "Not Found");
    }
    case "deleteArtifact": {
      const a = row(s, n("id"));
      if (a === undefined || !(a.status === "ready" || a.status === "expired"))
        return err(404, "Not Found");
      s.sql.exec(
        "UPDATE ci_artifacts SET status = 'deleted', updated_at = ? WHERE id = ?",
        now,
        a.id,
      );
      return { key: artifactKey(s.key, a.id), stored: a.status === "ready" };
    }
    case "summaryPut": {
      const id = n("jobId");
      const w = writable(s, id);
      if (isErr(w)) return w;
      s.sql.exec(
        "INSERT OR REPLACE INTO ci_summaries (job_id, bytes, at) VALUES (?, ?, ?)",
        id,
        n("bytes"),
        now,
      );
      s.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, w.runId);
      return { key: summaryKey(s.key, id) };
    }
    case "summaryInfo": {
      const j = s.checkRow(n("id"));
      if (j === undefined || j.kind !== "job") return err(404, "job not found");
      const src = j.log_job ?? j.id;
      const has =
        s.sql.exec("SELECT 1 FROM ci_summaries WHERE job_id = ?", src).toArray()
          .length > 0;
      return has
        ? { key: summaryKey(s.key, src) }
        : err(404, "this job wrote no summary");
    }
    default:
      return err(400, `unknown ci op ${op}`);
  }
}

// ---- the runner's door (behind x-githost-secret, checked by the caller) ----

const bad = (status: number, error: string) => json({ error }, status);
const out = (v: unknown, ok = 200) =>
  isErr(v) ? bad(v.$error, v.message) : json(v, ok);

async function smallJson(
  req: Request,
): Promise<Record<string, unknown> | undefined> {
  const len = Number(req.headers.get("content-length") ?? NaN);
  if (len > 1 << 20) return undefined;
  const text = await req.text();
  if (text.length > 1 << 20) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return isRecord(v) && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null;

const partsValid = (p: unknown): p is R2UploadedPart[] => {
  if (!Array.isArray(p)) return false;
  const parts: unknown[] = p;
  return (
    parts.length > 0 &&
    parts.length <= 10_000 &&
    parts.every(
      (x) =>
        isRecord(x) &&
        Number.isInteger(x.partNumber) &&
        typeof x.etag === "string",
    )
  );
};

/** `/internal/ci/artifacts/...` and `/internal/ci/summaries/...`. */
export async function artifactInternal(
  req: Request,
  env: Env,
  url: URL,
  scope: DispatchScope,
): Promise<Response> {
  const m =
    /^\/internal\/ci\/(artifacts|summaries)\/([^/]+)\/([^/]+)\/(.+)$/.exec(
      url.pathname,
    );
  const [, kind, ownerPart, namePart, restPart] = m ?? [];
  if (
    kind === undefined ||
    ownerPart === undefined ||
    namePart === undefined ||
    restPart === undefined
  )
    return bad(404, "not found");
  const owner = decodeURIComponent(ownerPart);
  const name = decodeURIComponent(namePart);
  const doName = repoDoName(owner, name);
  if (doName === undefined || !scopeCovers(scope, doName))
    return bad(404, "repository not found");
  const full = fullName(owner, name);
  // `names`: what a runner's request names, checked against its dispatch (scopeArgs).
  const scoped = scopedCi(env, doName, scope);
  const ci = (op: string, args: Record<string, unknown>, names: ScopeNames) =>
    scoped(op, { repo: full, ...args }, names);
  const rest = restPart.split("/");
  const method = req.method;

  if (kind === "summaries") {
    const jobId = Number(rest[0]);
    if (rest.length !== 1 || !Number.isSafeInteger(jobId) || method !== "PUT")
      return bad(404, "not found");
    const len = Number(req.headers.get("content-length"));
    if (req.body === null || !Number.isInteger(len) || len < 0)
      return bad(411, "a summary needs a content-length");
    if (len > MAX_SUMMARY)
      return bad(
        413,
        `a summary is at most ${MAX_SUMMARY} bytes; truncate it with a line saying so`,
      );
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > MAX_SUMMARY)
      return bad(413, `a summary is at most ${MAX_SUMMARY} bytes`);
    const r = await ci(
      "summaryPut",
      { jobId, bytes: body.byteLength },
      { job: jobId },
    );
    if (isErr(r)) return out(r);
    await env.packs.put((r as { key: string }).key, body, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    });
    return json({}, 201);
  }

  // runs/<runId>: the run's artifacts, for download-artifact.
  if (rest[0] === "runs" && rest.length === 2 && method === "GET") {
    const runId = Number(rest[1]);
    if (!Number.isSafeInteger(runId)) return bad(404, "not found");
    return out(await ci("artifactsForRun", { runId }, { run: runId }));
  }

  // zip/<id>: one artifact, streamed from one R2 get.
  if (rest[0] === "zip" && rest.length === 2 && method === "GET") {
    const id = Number(rest[1]);
    if (!Number.isSafeInteger(id)) return bad(404, "not found");
    const a = await ci("artifactZip", { id }, { artifact: id });
    if (isErr(a)) return out(a);
    const obj = await env.packs.get((a as { key: string }).key);
    if (obj === null) return bad(404, "the artifact's archive is missing");
    return new Response(obj.body, {
      headers: {
        "content-type": "application/zip",
        "content-length": String(obj.size),
      },
    });
  }

  const jobId = Number(rest[0]);
  if (!Number.isSafeInteger(jobId)) return bad(404, "not found");

  // <jobId>: start an upload.
  if (rest.length === 1 && method === "POST") {
    const v = await smallJson(req);
    if (v === undefined) return bad(400, "body must be a JSON object");
    const r = await ci(
      "artifactCreate",
      {
        jobId,
        name: v.name,
        size: v.size,
        digest: v.digest,
        retentionDays: v.retentionDays,
        overwrite: v.overwrite === true,
      },
      { job: jobId },
    );
    if (isErr(r)) return out(r);
    const c = r as {
      id: number;
      runId: number;
      key: string;
      expiresAt: string;
    };
    const up = await env.packs.createMultipartUpload(c.key, {
      httpMetadata: { contentType: "application/zip" },
    });
    // Owned by the repository until done or abort; aborted past CI_UPLOAD_MS (repo/uploads.ts).
    await ci(
      "uploadOwn",
      { key: c.key, uploadId: up.uploadId, until: Date.now() + CI_UPLOAD_MS },
      { job: jobId },
    );
    const uploadId = await sealUpload(
      env,
      c.key,
      up.uploadId,
      full,
      c.id,
      jobId,
    );
    return json(
      {
        artifactId: c.id,
        uploadId,
        partSize: ARTIFACT_PART,
        url: `${publicBase(env, url)}/${full}/actions/runs/${c.runId}/artifacts/${c.id}`,
        expiresAt: c.expiresAt,
      },
      201,
    );
  }

  const id = Number(rest[1]);
  if (rest.length < 3 || !Number.isSafeInteger(id))
    return bad(404, "not found");
  const opened = (token: string) => openUpload(env, token, full, id, jobId);

  // <jobId>/<id>/parts/<k>: one part, straight into R2.
  if (rest[2] === "parts" && rest.length === 4 && method === "PUT") {
    const part = Number(rest[3]);
    const token = req.headers.get("x-githost-upload-id");
    const len = Number(req.headers.get("content-length"));
    if (token === null || token === "")
      return bad(400, "x-githost-upload-id is required");
    if (!Number.isInteger(part) || part < 1 || part > 10_000)
      return bad(400, "part number must be 1..10000");
    if (req.body === null || !(Number.isInteger(len) && len > 0))
      return bad(411, "a part needs a content-length");
    if (len > ARTIFACT_PART)
      return bad(413, `a part is at most ${ARTIFACT_PART} bytes`);
    const up = await opened(token);
    if (up === undefined)
      return bad(403, "x-githost-upload-id isn't this artifact's upload");
    const p = await env.packs
      .resumeMultipartUpload(up.key, up.uploadId)
      .uploadPart(part, req.body);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }

  if (
    (rest[2] === "complete" || rest[2] === "abort") &&
    rest.length === 3 &&
    method === "POST"
  ) {
    const v = await smallJson(req);
    if (v === undefined || typeof v.uploadId !== "string")
      return bad(400, "uploadId is required");
    const up = await opened(v.uploadId);
    if (up === undefined)
      return bad(403, "uploadId isn't this artifact's upload");
    const { key } = up;
    const upload = env.packs.resumeMultipartUpload(key, up.uploadId);
    if (rest[2] === "abort") {
      await upload.abort().catch(() => {});
      return out(
        await ci(
          "artifactAbort",
          { id, jobId, uploadId: up.uploadId },
          { job: jobId },
        ),
      );
    }
    if (!partsValid(v.parts))
      return bad(400, "parts must be [{partNumber, etag}]");
    const obj = await upload.complete(v.parts);
    const r = await ci(
      "artifactDone",
      { id, jobId, size: obj.size, uploadId: up.uploadId },
      { job: jobId },
    );
    if (isErr(r)) {
      await env.packs.delete(key);
      return out(r);
    }
    const deleted = (r as { deleted: string[] }).deleted;
    if (deleted.length > 0) await env.packs.delete(deleted);
    return json({ id, size: obj.size });
  }

  return bad(404, "not found");
}

const publicBase = (env: Env, url: URL) => {
  const configured = env.PUBLIC_ORIGIN?.replace(/\/+$/, "") ?? "";
  return configured !== "" ? configured : url.origin;
};

// ---- the API (api.ts mounts these; its helpers come in, so there's no import cycle) ----

export interface ApiHelpers {
  op<T>(c: CiCtx, name: string, args?: Record<string, unknown>): Promise<T>;
  idParam(c: CiCtx, k: string): number;
  paging(c: CiCtx): { limit: number; offset: number; page: number };
  page(
    c: CiCtx,
    body: Record<string, unknown> & { total_count: number },
    p: { limit: number; page: number },
  ): Response;
  jsonRes(body: unknown, status?: number): Response;
  fail(status: number, message: string): never;
}

export function artifactRoutes(h: ApiHelpers, R: string): Route[] {
  const listing = (byRun: boolean) => async (c: CiCtx) => {
    const p = h.paging(c);
    const name = c.url.searchParams.get("name");
    const runId = byRun ? h.idParam(c, "run_id") : undefined;
    return h.page(
      c,
      await h.op(c, "listArtifacts", {
        runId,
        name: name !== null && name !== "" ? name : undefined,
        limit: p.limit,
        offset: p.offset,
      }),
      p,
    );
  };

  /** GitHub redirects to a signed blob URL; we stream the zip itself (one R2 get). */
  async function download(c: CiCtx): Promise<Response> {
    const id = h.idParam(c, "artifact_id");
    if (c.params.archive_format !== "zip") h.fail(404, "Not Found");
    const a = await h.op<{
      key: string;
      name: string;
      size: number;
      digest: string | null;
    }>(c, "artifactZip", { id });
    const obj = await c.env.packs.get(a.key);
    if (obj === null) h.fail(404, "the artifact's archive is missing");
    const headers: Record<string, string> = {
      "content-type": "application/zip",
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename="${a.name.replace(/[^\x20-\x7e]|"/g, "_")}.zip"; filename*=UTF-8''${encodeURIComponent(a.name)}.zip`,
    };
    if (a.digest !== null) headers["x-githost-digest"] = a.digest;
    return new Response(obj.body, { headers });
  }

  async function remove(c: CiCtx): Promise<Response> {
    const r = await h.op<{ key: string; stored: boolean }>(
      c,
      "deleteArtifact",
      { id: h.idParam(c, "artifact_id") },
    );
    if (r.stored) await c.env.packs.delete(r.key);
    return new Response(null, { status: 204 });
  }

  /** Ours: the job's GITHUB_STEP_SUMMARY, as the runner stored it (masked, ≤ 1 MiB). */
  async function summary(c: CiCtx): Promise<Response> {
    const r = await h.op<{ key: string }>(c, "summaryInfo", {
      id: h.idParam(c, "job_id"),
    });
    const obj = await c.env.packs.get(r.key);
    if (obj === null) h.fail(404, "this job wrote no summary");
    return new Response(obj.body, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-length": String(obj.size),
      },
    });
  }

  return [
    {
      method: "GET",
      pattern: `${R}/actions/artifacts`,
      action: "actions:read",
      handler: listing(false),
    },
    {
      method: "GET",
      pattern: `${R}/actions/runs/:run_id/artifacts`,
      action: "actions:read",
      handler: listing(true),
    },
    {
      method: "GET",
      pattern: `${R}/actions/artifacts/:artifact_id`,
      action: "actions:read",
      handler: async (c) =>
        h.jsonRes(
          await h.op(c, "getArtifact", { id: h.idParam(c, "artifact_id") }),
        ),
    },
    {
      method: "GET",
      pattern: `${R}/actions/artifacts/:artifact_id/:archive_format`,
      action: "actions:read",
      handler: download,
    },
    {
      method: "DELETE",
      pattern: `${R}/actions/artifacts/:artifact_id`,
      action: "actions:write",
      handler: remove,
    },
    {
      method: "GET",
      pattern: `${R}/actions/jobs/:job_id/summary`,
      action: "actions:read",
      handler: summary,
    },
  ];
}
