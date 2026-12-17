// The ci aspect's dependency cache (actions/cache; the gateway's ci/cache.ts), migration ci 16: the
// Repo's side of the runner's door, and GitHub's actions/caches API.
//
// An entry is one archive in the packs bucket at `ci/r<repo id>/caches/<id>`, written by an R2
// multipart upload its runner drives a part at a time through RepoService (ci-service.ts), which
// holds the bucket; this module decides every step and keeps the rows.
//
// Scopes, so one branch can't poison another's cache: a job writes only to its own run's ref,
// and reads that ref's entries, then (a pull request) its base branch's, then the default branch's.
// A pull_request_target run's ref is the default branch: it writes refs/pull/<n>/target instead.
// Lookup is actions/cache's: the key exactly, then each restore key as a prefix (newest first), each
// in that order of scopes, all with the same version. Only a running job of its run's current
// attempt, while that run hasn't completed, may use the cache.
//
// Size: a reservation says its size before any byte is sent. It's held against the owner's storage
// plan (the Tenant's `cache-entry` reserve, settled as the entry lands or released when it doesn't),
// and against the repository's cap (its usage policy, else MAX_CACHE_BYTES): the least recently
// used ready entries are evicted to make room (their R2 delete queued), or the reservation is
// refused. The parts an upload may send are the reservation's size in CACHE_PART parts; complete
// checks the size that arrived.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ReleasesActor from "../releases/releases-actor.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiCachesSql from "./ci-caches-sql.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import { ownJob } from "./ci-logs-ops.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import { overLimit } from "../repo/over-limit.ts";

/** Bytes per uploaded part (the last may be shorter): main's CACHE_PART. */
const CACHE_PART = 64 * 2 ** 20;
/** A repository's cache, in all (GitHub's default 10 GB). One entry may use all of it. */
const MAX_CACHE_BYTES = 10 * 2 ** 30;
/** Entries evicted at most per reservation, or deleted per call: one R2 batch. */
const EVICT_BATCH = 1000;
/** An upload not completed in this long no longer holds its space. */
const STALE_UPLOAD_MS = 6 * 3600_000;

/** A cache entry's upload, checked once it no longer holds its space (receiveAbandon). */
interface AbandonCacheMessage {
  readonly type: "ci/abandon-cache";
  readonly cacheId: number;
}

/**
 * ci/abandon-cache's receiver: an entry still uploading STALE_UPLOAD_MS after its reservation is
 * failed and its hold released, as the runner's own abort does, and its R2 upload aborted. One R2
 * call; never throws (an abort R2 refuses is already gone, or the bucket's abort rule's).
 */
async function receiveAbandon(
  context: Repo.Context,
  message: AbandonCacheMessage,
  now: number,
): Promise<void> {
  const open = context.storage.transactionSync(() => {
    const c = CiCachesSql.select(context.sql, message.cacheId);
    if (c === undefined || c.status !== "uploading") return undefined;
    CiCachesSql.setStatus(context.sql, c.id, "failed");
    ReleasesActor.enqueueSettle(
      context,
      "cache:" + String(c.id),
      0,
      c.reservationId ?? undefined,
      now,
    );
    return c.uploadId === null
      ? undefined
      : { key: cacheKey(context.entity.repoId, c.id), uploadId: c.uploadId };
  });
  if (open === undefined) return;
  await context.env.packs
    .resumeMultipartUpload(open.key, open.uploadId)
    .abort()
    .catch((error: unknown) => {
      console.error(
        "ci/abandon-cache: abort failed:",
        error instanceof Error ? error.message : String(error),
      );
    });
}

const fail = (status: number, message: string, type = "validation"): never => {
  throw new HttpError({ status, type, message });
};

/** An entry's R2 key. */
const cacheKey = (repoId: number, id: number): string =>
  "ci/r" + String(repoId) + "/caches/" + String(id);

/** Where job `jobId` reads (in order) and writes, by what started its run; 409 once its run has completed. */
function scopes(
  context: Repo.Context,
  jobId: number,
): { write: string; read: string[]; runId: number } {
  const job = ownJob(context, jobId);
  const run =
    job.runId === null
      ? undefined
      : CiRunsSql.selectRun(context.sql, context.entity.repoId, job.runId);
  if (run === undefined || run.attempt !== job.attempt)
    return fail(
      409,
      "job " + String(jobId) + "'s run attempt has been superseded",
      "conflict",
    );
  if (run.status === "completed")
    return fail(409, "this job's run has finished", "conflict");
  const ref = CiDispatchSql.dispatchOfRunning(context.sql, jobId);
  const d =
    (ref === undefined ? undefined : CiDispatchSql.select(context.sql, ref)) ??
    fail(404, "no such dispatch", "not-found");
  // pull_request_target runs at the default branch for anyone's pull: it writes a scope of its pull's
  // own, never the default branch's, which every branch reads.
  const write =
    d.body.event === "pull_request_target" && d.body.pr !== undefined
      ? "refs/pull/" + String(d.body.pr.number) + "/target"
      : d.body.ref;
  const read = [write];
  if (d.body.pr?.baseRef !== undefined)
    read.push("refs/heads/" + d.body.pr.baseRef);
  read.push("refs/heads/" + context.entity.defaultBranch);
  return { write, read: [...new Set(read)], runId: run.runId };
}

const validKey = (k: unknown): k is string =>
  typeof k === "string" && k.length > 0 && k.length <= 512 && !k.includes(",");
const validVersion = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

const field = (body: unknown, name: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, name)
    : undefined;

/** The repository's cap: its usage policy, else MAX_CACHE_BYTES. */
const capOf = (context: Repo.Context): number =>
  CiCachesSql.selectPolicy(context.sql) ?? MAX_CACHE_BYTES;

/** POST …/caches/lookup {keys, version}: actions/cache's lookup. The hit's last use is now. */
function lookup(
  context: Repo.Context,
  jobId: number,
  body: unknown,
  now: number,
): Ci.CacheLookup {
  const sc = scopes(context, jobId);
  const keys = field(body, "keys");
  const version = field(body, "version");
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > 10 ||
    !keys.every(validKey)
  )
    fail(400, "keys: 1..10 keys of 1..512 characters, no commas");
  if (!validVersion(version)) fail(400, "version must be 64 hex digits");
  const v = version as string;
  for (const [i, k] of (keys as string[]).entries())
    for (const scope of sc.read) {
      const hit = CiCachesSql.selectHit(context.sql, scope, v, k, i === 0);
      if (hit !== undefined) {
        CiCachesSql.touch(context.sql, hit.id, now);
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
  return { hit: null };
}

/** GET …/caches/:cacheId: may this job download the entry (one of the scopes it reads)? Its R2 key. */
function download(
  context: Repo.Context,
  jobId: number,
  id: number,
): Ci.CacheObject {
  const sc = scopes(context, jobId);
  const c = CiCachesSql.select(context.sql, id);
  if (c === undefined || c.status !== "ready" || !sc.read.includes(c.scope))
    return fail(404, "cache entry not found", "not-found");
  return { id, key: cacheKey(context.entity.repoId, id), size: c.size };
}

/**
 * POST …/caches {key, version, size}: an entry reserved in the job's own scope, its bytes held
 * against the owner's plan (one Tenant call) and the repository's cap, the least recently used
 * evicted to make room. 409 for a key and version that scope has; 413 past the cap; 403 past the plan.
 */
async function reserve(
  context: Repo.Context,
  jobId: number,
  body: unknown,
  now: number,
): Promise<Ci.CacheReserved> {
  const sc = scopes(context, jobId);
  const key = field(body, "key");
  const version = field(body, "version");
  const size = field(body, "size");
  if (!validKey(key)) return fail(400, "key: 1..512 characters, no commas");
  if (!validVersion(version)) return fail(400, "version must be 64 hex digits");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
    return fail(400, "size must be a positive number of bytes");
  const cap = capOf(context);
  if (size > cap)
    fail(
      413,
      "a cache entry is at most " +
        String(cap) +
        " bytes (this repository's cache in all)",
      "too-large",
    );
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: size,
    use: "cache-entry",
  });
  if (!held.ok) throw overLimit(held);
  const made = context.storage.transactionSync(
    ():
      | Ci.CacheReserved
      | { readonly refused: number; readonly message: string } => {
      const { sql } = context;
      if (CiCachesSql.taken(sql, sc.write, version, key, now - STALE_UPLOAD_MS))
        return {
          refused: 409,
          message:
            "a cache entry with key " +
            JSON.stringify(key) +
            " already exists in " +
            sc.write +
            "; entries can't be overwritten: change the key",
        };
      let free = cap - CiCachesSql.used(sql, now - STALE_UPLOAD_MS);
      const evicted: CiCachesSql.Row[] = [];
      if (free < size) {
        for (const c of CiCachesSql.selectLru(sql, EVICT_BATCH)) {
          if (free >= size) break;
          evicted.push(c);
          free += c.size;
        }
        if (free < size)
          return {
            refused: 413,
            message:
              "the cache is full (" +
              String(cap) +
              " bytes, uploads in progress included); try again later",
          };
        gone(context, evicted, now);
      }
      const id = CiCachesSql.insert(sql, {
        scope: sc.write,
        key,
        version,
        size,
        runId: sc.runId,
        jobId,
        reservationId: held.reservationId,
        now,
      });
      const abandon: AbandonCacheMessage = {
        type: "ci/abandon-cache",
        cacheId: id,
      };
      QueueSql.enqueue(sql, abandon, {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + STALE_UPLOAD_MS,
      });
      return {
        cacheId: id,
        key: cacheKey(repo.repoId, id),
        scope: sc.write,
        maxParts: Math.ceil(size / CACHE_PART),
        partSize: CACHE_PART,
      };
    },
  );
  if ("refused" in made) {
    // The plan's hold goes back.
    context.storage.transactionSync(() =>
      ReleasesActor.enqueueSettle(
        context,
        "cache-refused:" + held.reservationId,
        0,
        held.reservationId,
        now,
      ),
    );
    return fail(
      made.refused,
      made.message,
      made.refused === 409 ? "conflict" : "too-large",
    );
  }
  return made;
}

/** Ready entries gone (evicted or deleted): marked, their bytes uncounted, their R2 delete queued. */
function gone(
  context: Repo.Context,
  rows: readonly CiCachesSql.Row[],
  now: number,
): void {
  for (const c of rows) {
    CiCachesSql.setStatus(context.sql, c.id, "deleted");
    ReleasesActor.enqueueSettle(
      context,
      "cache-gone:" + String(c.id),
      -c.size,
      undefined,
      now,
    );
  }
  ReleasesActor.enqueueDelete(
    context,
    rows.map((c) => cacheKey(context.entity.repoId, c.id)),
    now,
  );
}

/** The job's own upload `id`, still uploading; 404 otherwise. */
function ownUpload(
  context: Repo.Context,
  jobId: number,
  id: number,
): CiCachesSql.Row {
  ownJob(context, jobId);
  const c = CiCachesSql.select(context.sql, id);
  if (c === undefined || c.jobId !== jobId || c.status !== "uploading")
    return fail(404, "no such upload", "not-found");
  return c;
}

/** POST …/caches/:cacheId/upload {uploadId}: RepoService's multipart upload, recorded once. */
function started(
  context: Repo.Context,
  jobId: number,
  id: number,
  body: unknown,
): Ci.CacheObject {
  const uploadId = field(body, "uploadId");
  if (typeof uploadId !== "string" || uploadId === "" || uploadId.length > 1024)
    fail(400, "uploadId is an upload's id");
  const c = ownUpload(context, jobId, id);
  if (c.uploadId !== null && c.uploadId !== uploadId)
    fail(409, "this entry's upload has begun", "conflict");
  CiCachesSql.setUpload(context.sql, id, uploadId as string);
  return { id, key: cacheKey(context.entity.repoId, id), size: c.size };
}

/**
 * POST …/caches/:cacheId/part {uploadId, part}: may part `part` of this upload be sent? Its R2 key.
 * 403 for another upload's id; 413 past the parts reserved.
 */
function part(
  context: Repo.Context,
  jobId: number,
  id: number,
  body: unknown,
): Ci.CachePart {
  const c = ownUpload(context, jobId, id);
  const n = field(body, "part");
  if (c.uploadId === null || field(body, "uploadId") !== c.uploadId)
    fail(403, "uploadId isn't this cache entry's upload", "forbidden");
  const maxParts = Math.ceil(c.size / CACHE_PART);
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > maxParts)
    fail(
      413,
      "this entry was reserved for " + String(maxParts) + " parts",
      "too-large",
    );
  return {
    key: cacheKey(context.entity.repoId, id),
    uploadId: c.uploadId as string,
    maxParts,
  };
}

/**
 * POST …/caches/:cacheId/complete {uploadId, size}: the size R2 holds once RepoService completed
 * the upload. Ready, its bytes settled, when it's the size reserved; else failed, its hold released,
 * and `{remove: true}` tells RepoService to delete what arrived.
 */
function complete(
  context: Repo.Context,
  jobId: number,
  id: number,
  body: unknown,
  now: number,
): Ci.CacheDone {
  const c = ownUpload(context, jobId, id);
  if (c.uploadId === null || field(body, "uploadId") !== c.uploadId)
    fail(403, "uploadId isn't this cache entry's upload", "forbidden");
  const size = field(body, "size");
  return context.storage.transactionSync(() => {
    if (size !== c.size) {
      CiCachesSql.setStatus(context.sql, id, "failed");
      ReleasesActor.enqueueSettle(
        context,
        "cache:" + String(id),
        0,
        c.reservationId ?? undefined,
        now,
      );
      return {
        id,
        remove: true,
        error:
          "the entry was reserved as " +
          String(c.size) +
          " bytes, and " +
          String(size) +
          " arrived",
      };
    }
    CiCachesSql.setStatus(context.sql, id, "ready");
    ReleasesActor.enqueueSettle(
      context,
      "cache:" + String(id),
      c.size,
      c.reservationId ?? undefined,
      now,
    );
    return { id, size: c.size };
  });
}

/** POST …/caches/:cacheId/abort {uploadId}: failed, its hold released; its upload is RepoService's to abort. */
function abort(
  context: Repo.Context,
  jobId: number,
  id: number,
  now: number,
): Ci.CacheObject {
  const c = ownUpload(context, jobId, id);
  context.storage.transactionSync(() => {
    CiCachesSql.setStatus(context.sql, id, "failed");
    ReleasesActor.enqueueSettle(
      context,
      "cache:" + String(id),
      0,
      c.reservationId ?? undefined,
      now,
    );
  });
  return { id, key: cacheKey(context.entity.repoId, id), size: c.size };
}

// ---- GitHub's actions/caches ----

const SORTS: Readonly<Record<string, CiCachesSql.Sort>> = {
  created_at: "created_at",
  last_accessed_at: "accessed_at",
  size_in_bytes: "size",
};

/** GET /ci/caches: GitHub's filters (`ref`, `key` prefix) and sorts, a page by limit and offset. */
function list(
  context: Repo.Context,
  url: URL,
  limit: number,
  offset: number,
): Ci.Caches {
  const q = url.searchParams;
  const sortName = q.get("sort") ?? "last_accessed_at";
  const sort = Object.hasOwn(SORTS, sortName) ? SORTS[sortName] : undefined;
  if (sort === undefined)
    fail(422, "sort is created_at, last_accessed_at or size_in_bytes");
  const filter = { ref: q.get("ref") ?? "", key: q.get("key") ?? "" };
  return {
    totalCount: CiCachesSql.count(context.sql, filter),
    caches: CiCachesSql.selectPage(
      context.sql,
      filter,
      sort as CiCachesSql.Sort,
      q.get("direction") === "asc",
      limit,
      offset,
    ).map(shapeOf),
  };
}

const shapeOf = (c: CiCachesSql.Row): Ci.CacheEntry => ({
  id: c.id,
  ref: c.scope,
  key: c.key,
  version: c.version,
  sizeInBytes: c.size,
  createdAt: c.createdAt,
  lastAccessedAt: c.accessedAt,
});

/**
 * DELETE /ci/caches?key=&ref= or /ci/caches/:id: ready entries deleted (their R2 delete queued), at
 * most EVICT_BATCH a call, with how many matching are left. 404 when none matches.
 */
function remove(
  context: Repo.Context,
  by: { readonly id: number } | { readonly key: string; readonly ref: string },
  now: number,
): Ci.CachesDeleted {
  return context.storage.transactionSync(() => {
    let rows: CiCachesSql.Row[];
    if ("id" in by) {
      const c = CiCachesSql.select(context.sql, by.id);
      rows = c !== undefined && c.status === "ready" ? [c] : [];
    } else {
      if (!validKey(by.key)) fail(422, "key is required");
      rows = CiCachesSql.selectByKey(context.sql, by.key, by.ref, EVICT_BATCH);
    }
    if (rows.length === 0) return fail(404, "Not Found", "not-found");
    gone(context, rows, now);
    return {
      deleted: rows.map(shapeOf),
      remaining:
        "id" in by ? 0 : CiCachesSql.countByKey(context.sql, by.key, by.ref),
    };
  });
}

/** GET /ci/caches/usage: the bytes and count held now. */
function usage(context: Repo.Context, now: number): Ci.CacheUsage {
  return {
    activeCachesSizeInBytes: CiCachesSql.used(
      context.sql,
      now - STALE_UPLOAD_MS,
    ),
    activeCachesCount: CiCachesSql.countReady(context.sql),
  };
}

/** GET /ci/caches/policy, or PUT {bytes} (1 to MAX_CACHE_BYTES, else 422): the cap, in bytes. */
function policy(context: Repo.Context, set: unknown): Ci.CachePolicy {
  if (set !== undefined) {
    const bytes = field(set, "bytes");
    if (
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > MAX_CACHE_BYTES
    )
      fail(422, "the limit is 1.." + String(MAX_CACHE_BYTES) + " bytes");
    CiCachesSql.setPolicy(context.sql, bytes as number);
  }
  return { maxBytes: capOf(context) };
}

export type { AbandonCacheMessage };
export {
  CACHE_PART,
  MAX_CACHE_BYTES,
  STALE_UPLOAD_MS,
  receiveAbandon,
  abort,
  cacheKey,
  complete,
  download,
  list,
  lookup,
  part,
  policy,
  remove,
  reserve,
  started,
  usage,
};
