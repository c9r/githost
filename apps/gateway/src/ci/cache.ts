import type { R2UploadedPart, SqlStorage } from "@cloudflare/workers-types";
import { CI_UPLOAD_MS } from "../repo/uploads";
import type { Json } from "../json";
// The dependency cache (actions/cache): the runner's door, the Repo DO's ops, and GitHub's
// caches API.
//
// An entry is one archive in R2 at `ci/<r<id>>/cache/<id>` (the repository's storage key, never
// its name), written by an R2 multipart upload the runner drives a part at a time, as artifacts
// are. Its row in the Repo DO says its scope (a ref), key, version, size, and when it was last
// used. Entries are immutable: a key that exists in a scope with that version can't be written
// again (as on GitHub).
//
// Scopes, so one branch can't poison another's cache (ci-lead):
// - A run writes only to its own ref: refs/heads/<b>, refs/tags/<t>, or refs/pull/<n>/head for
//   a pull request (a fork's or not). Nobody else's scope, ever.
// - A run reads its own scope, then (a pull request) its base branch's, then the default branch's,
//   which is read live from the Repo DO (one fact, in the same call).
// - Lookup is actions/cache's: the key exactly, then each restore key as a prefix (the newest
//   entry first), each in that order of scopes, all with the same version.
//
// Size: at most MAX_CACHE_BYTES per repository. A reservation says its size before any byte is
// sent; the DO evicts the least recently used ready entries to make room (one R2 batch delete) or
// refuses. The upload id carries the most parts the reservation allows, so parts can't outgrow it;
// complete checks the size that arrived.
//
// Subrequests per request, whatever the cache's size or count of entries:
//   POST /internal/ci/caches/<o>/<n>/<jobId>/lookup            Repo 1
//   GET  /internal/ci/caches/<o>/<n>/<jobId>/<id>              Repo 1 + R2 1 (get, streamed)
//   POST /internal/ci/caches/<o>/<n>/<jobId>                   Repo 1 + R2 ≤1 (evict) + R2 1 (create upload)
//   PUT  /internal/ci/caches/<o>/<n>/<jobId>/<id>/parts/<k>    R2 1 (upload part)
//   POST /internal/ci/caches/<o>/<n>/<jobId>/<id>/complete     R2 1 + Repo 1 (+ R2 1 to delete a refused one)
//   POST /internal/ci/caches/<o>/<n>/<jobId>/<id>/abort        R2 1 + Repo 1
// The API (after authorization): one Repo DO call, plus one R2 batch delete for DELETE.

import { ownValue } from "../own";
import type { Env } from "../env";
import { json, timingSafeEqual } from "../env";
import type { CiCtx, Route } from "./api";
import type { ApiHelpers } from "./artifacts";
import {
  type DispatchScope,
  internalSecret,
  scopeCovers,
  scopedCi,
} from "./dispatchtoken";
import { fullName, repoDoName } from "./names";
import { iso } from "./shape";
import * as PlansCi from "../plans/plans-ci";
import type { CiError, CiStore, Dispatch } from "./store";

/** Bytes per uploaded part (the last may be shorter). */
export const CACHE_PART = 64 * 2 ** 20;
/** A repository's cache, in all (GitHub's default: 10 GB). One entry may use all of it. */
export const MAX_CACHE_BYTES = 10 * 2 ** 30;
/** Entries evicted at most per reservation (one R2 batch delete takes ≤ 1000 keys). */
const EVICT_BATCH = 1000;
/** An upload not completed in this long no longer holds its space. */
const STALE_UPLOAD_MS = 6 * 3600_000;

// Frozen: version 1 of the Repo DO's "ci" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const CACHE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ci_caches (
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL,
    size INTEGER NOT NULL, status TEXT NOT NULL, run_id INTEGER, job_id INTEGER,
    created_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS ci_caches_lookup ON ci_caches(scope, version, key, status);
  CREATE INDEX IF NOT EXISTS ci_caches_lru ON ci_caches(status, accessed_at);
`;

const err = (status: number, message: string): CiError => ({
  $error: status,
  message,
});
const isErr = (v: unknown): v is CiError =>
  v !== null && typeof v === "object" && "$error" in v;

export const cacheKey = (key: string, id: number) => `ci/${key}/cache/${id}`;

type CacheRow = {
  id: number;
  scope: string;
  key: string;
  version: string;
  size: number;
  status: "uploading" | "ready" | "failed" | "deleted";
  run_id: number | null;
  job_id: number | null;
  created_at: number;
  accessed_at: number;
};

// ---- scopes ----

/** The default branch as the repository answers it (repo.ts state(): the chosen one while it exists, else main, master, the first). */
export function defaultBranch(sql: SqlStorage): string | undefined {
  try {
    const has = (n: string) =>
      sql.exec("SELECT 1 FROM refs WHERE name = ?", n).toArray().length > 0;
    const chosen = sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'default_branch'")
      .toArray()[0]?.v;
    if (chosen !== undefined && has(chosen)) return chosen;
    for (const n of ["refs/heads/main", "refs/heads/master"])
      if (has(n)) return n;
    return sql
      .exec<{ name: string }>(
        "SELECT name FROM refs WHERE name LIKE 'refs/heads/%' ORDER BY name LIMIT 1",
      )
      .toArray()[0]?.name;
  } catch {
    return undefined; // no git tables (unit tests that register runs directly)
  }
}

/** Where job `jobId` reads (in order) and writes. */
function scopes(
  s: CiStore,
  jobId: number,
): { write: string; read: string[]; runId: number } | CiError {
  const j = s.checkRow(jobId);
  if (j === undefined || j.kind !== "job") return err(404, "job not found");
  const r = s.runRow(j.run_id!)!;
  if (r.status === "completed") return err(409, "this job's run has finished");
  const d = JSON.parse(
    s.sql
      .exec<{ d: string }>(
        "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
        r.id,
      )
      .one().d,
  ) as Dispatch;
  const read = [r.ref];
  if (d.pr?.baseRef !== undefined) read.push(`refs/heads/${d.pr.baseRef}`);
  const def = defaultBranch(s.sql);
  if (def !== undefined) read.push(def);
  return { write: r.ref, read: [...new Set(read)], runId: r.id };
}

// ---- the Repo DO's side ----

const validKey = (k: unknown): k is string =>
  typeof k === "string" && k.length > 0 && k.length <= 512 && !k.includes(",");
const validVersion = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** actions/cache's lookup: the key exactly, then each restore key as a prefix, newest first, scope by scope. */
function lookup(
  s: CiStore,
  a: { jobId: number; keys: unknown; version: unknown },
  now: number,
) {
  const sc = scopes(s, a.jobId);
  if (isErr(sc)) return sc;
  const keys = Array.isArray(a.keys) ? a.keys : [];
  if (keys.length === 0 || keys.length > 10 || !keys.every(validKey))
    return err(400, "keys: 1..10 keys of 1..512 characters, no commas");
  if (!validVersion(a.version))
    return err(400, "version must be 64 hex digits");
  for (const [i, k] of keys.entries()) {
    for (const scope of sc.read) {
      const hit =
        i === 0
          ? s.sql
              .exec<CacheRow>(
                "SELECT * FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND status = 'ready' ORDER BY id DESC LIMIT 1",
                scope,
                a.version,
                k,
              )
              .toArray()[0]
          : s.sql
              .exec<CacheRow>(
                "SELECT * FROM ci_caches WHERE scope = ? AND version = ? AND key >= ? AND key < ? AND status = 'ready' ORDER BY created_at DESC, id DESC LIMIT 1",
                scope,
                a.version,
                k,
                `${k}\u{10ffff}`,
              )
              .toArray()[0];
      if (hit !== undefined) {
        s.sql.exec(
          "UPDATE ci_caches SET accessed_at = ? WHERE id = ?",
          now,
          hit.id,
        );
        return {
          hit: {
            id: hit.id,
            key: hit.key,
            scope: hit.scope,
            size: hit.size,
            exact: i === 0,
          },
        };
      }
    }
  }
  return { hit: null };
}

/** May job `jobId` download entry `id` (one of the scopes it reads)? Its R2 key. */
function download(s: CiStore, jobId: number, id: number) {
  const sc = scopes(s, jobId);
  if (isErr(sc)) return sc;
  const c = s.sql
    .exec<CacheRow>(
      "SELECT * FROM ci_caches WHERE id = ? AND status = 'ready'",
      id,
    )
    .toArray()[0];
  if (c === undefined || !sc.read.includes(c.scope))
    return err(404, "cache entry not found");
  return { key: cacheKey(s.key, id), size: c.size };
}

/** Bytes held: ready entries, and uploads still within STALE_UPLOAD_MS. */
function used(s: CiStore, now: number): number {
  return (
    s.sql
      .exec<{ n: number | null }>(
        "SELECT SUM(size) AS n FROM ci_caches WHERE status = 'ready' OR (status = 'uploading' AND created_at > ?)",
        now - STALE_UPLOAD_MS,
      )
      .one().n ?? 0
  );
}

/**
 * Reserve an entry in the job's own scope: refused if that key and version exist there (entries
 * are immutable) or it can't fit under `cap` even after evicting the least recently used. Returns
 * its id, R2 key, the most parts it may send, and the R2 keys evicted (the caller deletes them).
 */
function reserve(
  s: CiStore,
  a: { jobId: number; key: unknown; version: unknown; size: unknown },
  now: number,
  cap: number,
) {
  const sc = scopes(s, a.jobId);
  if (isErr(sc)) return sc;
  if (!validKey(a.key)) return err(400, "key: 1..512 characters, no commas");
  if (!validVersion(a.version))
    return err(400, "version must be 64 hex digits");
  const size = Number(a.size);
  if (!Number.isSafeInteger(size) || size <= 0)
    return err(400, "size must be a positive number of bytes");
  if (size > cap)
    return err(
      413,
      `a cache entry is at most ${cap} bytes (this repository's cache in all)`,
    );
  return s.storage.transactionSync(() => {
    const taken =
      s.sql
        .exec(
          "SELECT 1 FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND (status = 'ready' OR (status = 'uploading' AND created_at > ?))",
          sc.write,
          a.version,
          a.key,
          now - STALE_UPLOAD_MS,
        )
        .toArray().length > 0;
    if (taken)
      return err(
        409,
        `a cache entry with key ${JSON.stringify(a.key)} already exists in ${sc.write}; entries can't be overwritten: change the key`,
      );
    let free = cap - used(s, now);
    const evicted: number[] = [];
    if (free < size) {
      for (const c of s.sql.exec<{ id: number; size: number }>(
        "SELECT id, size FROM ci_caches WHERE status = 'ready' ORDER BY accessed_at, id LIMIT ?",
        EVICT_BATCH,
      )) {
        if (free >= size) break;
        evicted.push(c.id);
        free += c.size;
      }
      if (free < size)
        return err(
          413,
          `the cache is full (${cap} bytes, uploads in progress included); try again later`,
        );
      for (const id of evicted)
        s.sql.exec(
          "UPDATE ci_caches SET status = 'deleted', deleted_at = ? WHERE id = ?",
          now,
          id,
        );
    }
    const id = s.sql
      .exec<{ id: number }>(
        "INSERT INTO ci_caches (scope, key, version, size, status, run_id, job_id, created_at, accessed_at) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?) RETURNING id",
        sc.write,
        a.key,
        a.version,
        size,
        sc.runId,
        a.jobId,
        now,
        now,
      )
      .one().id;
    return {
      id,
      key: cacheKey(s.key, id),
      scope: sc.write,
      maxParts: Math.ceil(size / CACHE_PART),
      evicted: evicted.map((e) => cacheKey(s.key, e)),
    };
  });
}

function done(s: CiStore, id: number, jobId: number, size: number) {
  const c = s.sql
    .exec<CacheRow>("SELECT * FROM ci_caches WHERE id = ?", id)
    .toArray()[0];
  if (c === undefined || c.job_id !== jobId || c.status !== "uploading")
    return err(404, "no such upload");
  if (size !== c.size) {
    s.sql.exec("UPDATE ci_caches SET status = 'failed' WHERE id = ?", id);
    return err(
      400,
      `the entry was reserved as ${c.size} bytes, and ${size} arrived`,
    );
  }
  s.sql.exec("UPDATE ci_caches SET status = 'ready' WHERE id = ?", id);
  return { id, size };
}

function shape(c: CacheRow) {
  return {
    id: c.id,
    ref: c.scope,
    key: c.key,
    version: c.version,
    size_in_bytes: c.size,
    created_at: iso(c.created_at),
    last_accessed_at: iso(c.accessed_at),
  };
}

const SORTS: Record<string, string> = {
  created_at: "created_at",
  last_accessed_at: "accessed_at",
  size_in_bytes: "size",
};

/** `GET actions/caches`: GitHub's filters (`ref`, `key` prefix) and sorts. */
function list(
  s: CiStore,
  a: Record<string, unknown>,
  limit: number,
  offset: number,
) {
  const where = ["status = 'ready'"];
  const args: unknown[] = [];
  if (typeof a.ref === "string" && a.ref !== "") {
    where.push("scope = ?");
    args.push(a.ref);
  }
  if (typeof a.key === "string" && a.key !== "") {
    where.push("key >= ? AND key < ?");
    args.push(a.key, `${a.key}\u{10ffff}`);
  }
  const sort =
    ownValue(SORTS, typeof a.sort === "string" ? a.sort : "last_accessed_at") ??
    "accessed_at";
  const dir = a.direction === "asc" ? "ASC" : "DESC";
  const w = where.join(" AND ");
  const total = s.sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ci_caches WHERE ${w}`,
      ...args,
    )
    .one().n;
  const rows = s.sql
    .exec<CacheRow>(
      `SELECT * FROM ci_caches WHERE ${w} ORDER BY ${sort} ${dir}, id ${dir} LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    )
    .toArray();
  return { total_count: total, actions_caches: rows.map(shape) };
}

/** Delete by id, or by key (and ref): their R2 keys for the caller, at most EVICT_BATCH. */
function remove(s: CiStore, a: Record<string, unknown>) {
  let rows: CacheRow[];
  if (a.id !== undefined)
    rows = s.sql
      .exec<CacheRow>(
        "SELECT * FROM ci_caches WHERE id = ? AND status = 'ready'",
        Number(a.id),
      )
      .toArray();
  else {
    if (!validKey(a.key)) return err(422, "key is required");
    rows = (
      typeof a.ref === "string" && a.ref !== ""
        ? s.sql.exec<CacheRow>(
            "SELECT * FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready' LIMIT ?",
            a.key,
            a.ref,
            EVICT_BATCH,
          )
        : s.sql.exec<CacheRow>(
            "SELECT * FROM ci_caches WHERE key = ? AND status = 'ready' LIMIT ?",
            a.key,
            EVICT_BATCH,
          )
    ).toArray();
  }
  if (rows.length === 0) return err(404, "Not Found");
  for (const c of rows)
    s.sql.exec(
      "UPDATE ci_caches SET status = 'deleted', deleted_at = ? WHERE id = ?",
      Date.now(),
      c.id,
    );
  // One call deletes at most EVICT_BATCH (their R2 objects go in one delete): it says how many
  // matching caches are left, for the caller to delete again.
  const remaining =
    a.id !== undefined
      ? 0
      : typeof a.ref === "string" && a.ref !== ""
        ? s.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready'",
              a.key,
              a.ref,
            )
            .one().n
        : s.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM ci_caches WHERE key = ? AND status = 'ready'",
              a.key,
            )
            .one().n;
  return {
    deleted: rows.map(shape),
    keys: rows.map((c) => cacheKey(s.key, c.id)),
    remaining,
  };
}

/** This repository's cap: its usage policy (PATCH actions/cache/usage-policy), else MAX_CACHE_BYTES. */
export const capOf = (s: CiStore) => {
  const set = Number(s.meta("cache_max_bytes"));
  return set === 0 || Number.isNaN(set) ? MAX_CACHE_BYTES : set;
};

export async function cacheOp(
  s: CiStore,
  op: string,
  args: Record<string, unknown>,
): Promise<Json> {
  const n = (k: string) => Number(args[k]);
  const now = Date.now();
  const cap = capOf(s);
  switch (op) {
    case "cacheLookup":
      return lookup(
        s,
        { jobId: n("jobId"), keys: args.keys, version: args.version },
        now,
      );
    case "cacheDownload":
      return download(s, n("jobId"), n("id"));
    case "cacheReserve": {
      // Plans (M6): room in the owner's storage, checked at the entry's full size (conservative:
      // an eviction within this repository's cap may free some). Refused, actions/cache warns
      // and the job goes on.
      const refused = await PlansCi.uploadRefusal(
        s.sql,
        s.env,
        n("size"),
        "cache entry",
      );
      if (refused !== null) return err(403, refused);
      return reserve(
        s,
        {
          jobId: n("jobId"),
          key: args.key,
          version: args.version,
          size: args.size,
        },
        now,
        cap,
      );
    }
    case "cacheDone":
      return done(s, n("id"), n("jobId"), n("size"));
    case "cacheAbort": {
      s.sql.exec(
        "UPDATE ci_caches SET status = 'failed' WHERE id = ? AND job_id = ? AND status = 'uploading'",
        n("id"),
        n("jobId"),
      );
      return {};
    }
    case "cacheList":
      return list(s, args, n("limit"), n("offset"));
    case "cacheDelete":
      return s.storage.transactionSync(() => remove(s, args));
    case "cacheUsage":
      return {
        full_name: s.repo,
        active_caches_size_in_bytes: used(s, now),
        active_caches_count: s.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM ci_caches WHERE status = 'ready'",
          )
          .one().n,
      };
    case "cachePolicy": {
      const bytes = args.bytes;
      if (bytes !== undefined) {
        if (
          typeof bytes !== "number" ||
          !Number.isSafeInteger(bytes) ||
          bytes < 1 ||
          bytes > MAX_CACHE_BYTES
        )
          return err(422, `the limit is 1..${MAX_CACHE_BYTES} bytes`);
        s.setMeta("cache_max_bytes", String(bytes));
      }
      const b = capOf(s);
      return {
        repo_cache_size_limit_in_gb: Math.floor(b / 2 ** 30),
        repo_cache_size_limit_in_bytes: b,
      };
    }
    default:
      return err(400, `unknown ci op ${op}`);
  }
}

// ---- upload ids that carry their R2 key and the parts allowed (as artifacts' do) ----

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
async function mac(
  env: Env,
  key: string,
  uploadId: string,
  maxParts: number,
  full: string,
  id: number,
  jobId: number,
): Promise<string> {
  // No secret, no MAC: one under the empty key is anyone's. Unreachable today (no dispatch token
  // is signed without the secret), and refused here too rather than relying on that.
  const secret = internalSecret(env);
  if (secret === undefined)
    throw new Error("cache upload MAC: no INTERNAL_SECRET");
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msg = [
    "githost ci cache upload",
    key,
    uploadId,
    maxParts,
    full.toLowerCase(),
    id,
    jobId,
  ].join("\n");
  return b64url(
    new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg))),
  );
}
async function seal(
  env: Env,
  key: string,
  uploadId: string,
  maxParts: number,
  full: string,
  id: number,
  jobId: number,
): Promise<string> {
  return `${b64url(enc.encode(key))}.${b64url(enc.encode(uploadId))}.${maxParts}.${await mac(env, key, uploadId, maxParts, full, id, jobId)}`;
}
async function open(
  env: Env,
  token: string,
  full: string,
  id: number,
  jobId: number,
): Promise<{ key: string; uploadId: string; maxParts: number } | undefined> {
  // Four non-empty parts, no more.
  const [, k, u, p, m] =
    /^([^.]+)\.([^.]+)\.([^.]+)\.([^.]+)$/.exec(token) ?? [];
  if (k === undefined || u === undefined || p === undefined || m === undefined)
    return undefined;
  const key = unb64url(k);
  const uploadId = unb64url(u);
  const maxParts = Number(p);
  if (
    key === undefined ||
    uploadId === undefined ||
    !Number.isSafeInteger(maxParts) ||
    !new RegExp(`^ci/r\\d+/cache/${id}$`).test(key)
  )
    return undefined;
  return timingSafeEqual(
    m,
    await mac(env, key, uploadId, maxParts, full, id, jobId),
  )
    ? { key, uploadId, maxParts }
    : undefined;
}

// ---- the runner's door ----

const bad = (status: number, message: string) =>
  json({ error: message }, status);
const out = (v: unknown) => (isErr(v) ? bad(v.$error, v.message) : json(v));
async function smallJson(
  req: Request,
): Promise<Record<string, unknown> | undefined> {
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

/** Parts as the runner sends them to complete an upload: `[{partNumber, etag}]`. */
const wellFormedParts = (p: unknown): p is R2UploadedPart[] =>
  Array.isArray(p) &&
  p.every(
    (x: unknown) =>
      isRecord(x) &&
      Number.isInteger(x.partNumber) &&
      typeof x.etag === "string",
  );

/** `/internal/ci/caches/<o>/<n>/<jobId>/...` */
export async function cacheInternal(
  req: Request,
  env: Env,
  url: URL,
  scope: DispatchScope,
): Promise<Response> {
  const m = /^\/internal\/ci\/caches\/([^/]+)\/([^/]+)\/(\d+)(?:\/(.+))?$/.exec(
    url.pathname,
  );
  const [, o, n, job, tail] = m ?? [];
  if (o === undefined || n === undefined) return bad(404, "not found");
  const owner = decodeURIComponent(o);
  const name = decodeURIComponent(n);
  const doName = repoDoName(owner, name);
  if (doName === undefined || !scopeCovers(scope, doName))
    return bad(404, "repository not found");
  const full = fullName(owner, name);
  const jobId = Number(job);
  // A runner's request: the job must be its dispatch's (scopeArgs).
  const scoped = scopedCi(env, doName, scope);
  const ci = (op: string, args: Record<string, unknown>) =>
    scoped(op, { repo: full, ...args }, { job: jobId });
  const rest = tail !== undefined ? tail.split("/") : [];
  const method = req.method;

  if (rest.length === 0 && method === "POST") {
    const v = await smallJson(req);
    if (v === undefined) return bad(400, "body must be a JSON object");
    const r = await ci("cacheReserve", {
      jobId,
      key: v.key,
      version: v.version,
      size: v.size,
    });
    if (isErr(r)) return out(r);
    const c = r as {
      id: number;
      key: string;
      scope: string;
      maxParts: number;
      evicted: string[];
    };
    if (c.evicted.length > 0) await env.packs.delete(c.evicted);
    const up = await env.packs.createMultipartUpload(c.key);
    // Owned by the repository until done or abort; aborted past CI_UPLOAD_MS (repo/uploads.ts).
    await ci("uploadOwn", {
      key: c.key,
      uploadId: up.uploadId,
      until: Date.now() + CI_UPLOAD_MS,
    });
    return json(
      {
        cacheId: c.id,
        scope: c.scope,
        uploadId: await seal(
          env,
          c.key,
          up.uploadId,
          c.maxParts,
          full,
          c.id,
          jobId,
        ),
        partSize: CACHE_PART,
      },
      201,
    );
  }
  if (rest.length === 1 && rest[0] === "lookup" && method === "POST") {
    const v = await smallJson(req);
    if (v === undefined) return bad(400, "body must be a JSON object");
    return out(
      await ci("cacheLookup", { jobId, keys: v.keys, version: v.version }),
    );
  }
  const id = Number(rest[0]);
  if (!Number.isSafeInteger(id)) return bad(404, "not found");
  if (rest.length === 1 && method === "GET") {
    const r = await ci("cacheDownload", { jobId, id });
    if (isErr(r)) return out(r);
    const obj = await env.packs.get((r as { key: string }).key);
    if (obj === null) return bad(404, "the cache entry's archive is missing");
    return new Response(obj.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(obj.size),
      },
    });
  }
  const opened = (token: string) => open(env, token, full, id, jobId);
  if (rest[1] === "parts" && rest.length === 3 && method === "PUT") {
    const part = Number(rest[2]);
    const token = req.headers.get("x-githost-upload-id");
    const len = Number(req.headers.get("content-length"));
    if (token === null || token === "")
      return bad(400, "x-githost-upload-id is required");
    if (req.body === null || !(Number.isInteger(len) && len > 0))
      return bad(411, "a part needs a content-length");
    if (len > CACHE_PART)
      return bad(413, `a part is at most ${CACHE_PART} bytes`);
    const up = await opened(token);
    if (up === undefined)
      return bad(403, "x-githost-upload-id isn't this cache entry's upload");
    // The reservation's size, in parts: nothing past it is taken (the cap was checked there).
    if (!Number.isInteger(part) || part < 1 || part > up.maxParts)
      return bad(413, `this entry was reserved for ${up.maxParts} parts`);
    const p = await env.packs
      .resumeMultipartUpload(up.key, up.uploadId)
      .uploadPart(part, req.body);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }
  if (
    (rest[1] === "complete" || rest[1] === "abort") &&
    rest.length === 2 &&
    method === "POST"
  ) {
    const v = await smallJson(req);
    if (v === undefined || typeof v.uploadId !== "string")
      return bad(400, "uploadId is required");
    const up = await opened(v.uploadId);
    if (up === undefined)
      return bad(403, "uploadId isn't this cache entry's upload");
    const upload = env.packs.resumeMultipartUpload(up.key, up.uploadId);
    if (rest[1] === "abort") {
      await upload.abort().catch(() => {});
      return out(await ci("cacheAbort", { id, jobId, uploadId: up.uploadId }));
    }
    const parts = v.parts;
    if (
      !wellFormedParts(parts) ||
      parts.length === 0 ||
      parts.length > up.maxParts
    )
      return bad(
        400,
        `parts must be 1..${up.maxParts} of [{partNumber, etag}]`,
      );
    const obj = await upload.complete(parts);
    const r = await ci("cacheDone", {
      id,
      jobId,
      size: obj.size,
      uploadId: up.uploadId,
    });
    if (isErr(r)) {
      await env.packs.delete(up.key);
      return out(r);
    }
    return json(r);
  }
  return bad(404, "not found");
}

// ---- the API: GitHub's actions/caches ----

export function cacheRoutes(h: ApiHelpers, R: string): Route[] {
  async function del(
    c: CiCtx,
    args: Record<string, unknown>,
  ): Promise<Response> {
    const r = await h.op<{
      deleted: unknown[];
      keys: string[];
      remaining: number;
    }>(c, "cacheDelete", args);
    await c.env.packs.delete(r.keys);
    return args.id !== undefined
      ? new Response(null, { status: 204 })
      : h.jsonRes({
          total_count: r.deleted.length,
          actions_caches: r.deleted,
          // githost's: past EVICT_BATCH a call deletes the first 1000 and says how many are left.
          remaining: r.remaining,
        });
  }
  return [
    {
      method: "GET",
      pattern: `${R}/actions/caches`,
      action: "actions:read",
      handler: async (c) => {
        const p = h.paging(c);
        const q = c.url.searchParams;
        const args = {
          ref: q.get("ref") ?? undefined,
          key: q.get("key") ?? undefined,
          sort: q.get("sort") ?? undefined,
          direction: q.get("direction") ?? undefined,
        };
        return h.page(
          c,
          await h.op(c, "cacheList", {
            ...args,
            limit: p.limit,
            offset: p.offset,
          }),
          p,
        );
      },
    },
    {
      method: "DELETE",
      pattern: `${R}/actions/caches`,
      action: "actions:write",
      handler: (c) =>
        del(c, {
          key: c.url.searchParams.get("key") ?? undefined,
          ref: c.url.searchParams.get("ref") ?? undefined,
        }),
    },
    {
      method: "DELETE",
      pattern: `${R}/actions/caches/:cache_id`,
      action: "actions:write",
      handler: (c) => del(c, { id: h.idParam(c, "cache_id") }),
    },
    {
      method: "GET",
      pattern: `${R}/actions/cache/usage`,
      action: "actions:read",
      handler: async (c) => h.jsonRes(await h.op(c, "cacheUsage")),
    },
    // GitHub Enterprise's per-repository limit, in GB; `repo_cache_size_limit_in_bytes` is ours (finer).
    {
      method: "GET",
      pattern: `${R}/actions/cache/usage-policy`,
      action: "actions:read",
      handler: async (c) => h.jsonRes(await h.op(c, "cachePolicy")),
    },
    {
      method: "PATCH",
      pattern: `${R}/actions/cache/usage-policy`,
      action: "settings:write",
      handler: async (c) => {
        const v = (await c.req.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        if (v === null || typeof v !== "object")
          h.fail(400, "Problems parsing JSON");
        const gb = v.repo_cache_size_limit_in_gb;
        const bytes =
          v.repo_cache_size_limit_in_bytes ??
          (typeof gb === "number" ? gb * 2 ** 30 : undefined);
        if (bytes === undefined)
          h.fail(
            422,
            "repo_cache_size_limit_in_gb (or repo_cache_size_limit_in_bytes) is required",
          );
        await h.op(c, "cachePolicy", { bytes });
        return new Response(null, { status: 204 });
      },
    },
  ];
}
