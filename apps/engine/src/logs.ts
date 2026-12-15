// EngineService's CI log routes (program design/ci.md, "Logs"): a job's log stored whole once its
// runner uploads it, and read back a bounded range at a time. Logs live under `ci/<repo>/logs/<job>`
// in the engine's bucket, beside `packs/` and `tmp/` and never under them, so collection, which
// lists and deletes only `packs/<repo>/`, can't reach one. Each route verifies a `log` grant from
// repo: its scope's `keys` is the one log it may touch, bound by the grant's digest, and a put's
// grant also writes its own repository (`write` is the grant's repo).
//
// A run attempt's logs as one ZIP are EngineDomain's (/logs/zip, built in the Container): zipOf
// checks that call's `log` grant names exactly the ZIP's key and its jobs' logs, as the routes
// here check theirs.
//
// Logs and ZIPs past the repository's retention are deleted by repo's ci/prune through /logs/delete:
// at most MAX_LOG_DELETE keys, exactly the ones its grant names, in one batched R2 delete.
//
// Calls, each fixed: put 1; range 1; get 1; delete 1.

import type { IssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { LogsZipJob, Purpose } from "./engine.ts";
import { type Verified, verifyGranted } from "./grants.ts";

/** Most bytes one job's log stores: past it, the runner keeps the log's tail (GitHub's own cap). */
export const MAX_LOG = 64 * 1024 * 1024;
/** Most bytes one range read answers: a long log reads in pieces, each one bounded. */
export const MAX_LOG_RANGE = 1024 * 1024;
/** The header a range's answer carries the whole log's size in. */
export const LOG_SIZE_HEADER = "x-githost-log-size";

/** A stream that passes exactly the bytes it was made for (workerd's FixedLengthStream). */
export interface SizedStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream;
}

/** A stored log as the bucket answers it: its whole size, and its bytes (or the range's). */
export interface StoredLog {
  readonly size: number;
  readonly body: ReadableStream<Uint8Array>;
}

/**
 * The bucket as these routes use it: R2Bucket in the Worker, a Map in a unit test. Its streams
 * are the runtime's own globals, so R2's binding and Node's streams each satisfy it as they are.
 */
export interface LogStore {
  put(
    key: string,
    value: ReadableStream<Uint8Array>,
    options: { readonly httpMetadata: { readonly contentType: string } },
  ): Promise<{ readonly size: number }>;
  get(
    key: string,
    options?: {
      readonly range: { readonly offset: number; readonly length: number };
    },
  ): Promise<StoredLog | null>;
  /** R2's batched delete: at most 1000 keys in one call. */
  delete(keys: string[]): Promise<void>;
}

/** What each route needs: the bucket, and the keys its grant verifies against. */
export interface LogsContext {
  readonly packs: LogStore;
  readonly keys: IssuerKeys;
}

/** R2's error code for a range that starts past the object's end, in its binding's messages. */
const INVALID_RANGE = "10039";

/** A job log's key: `ci/<repo>/logs/<job id>`. */
const LOG_KEY = /^ci\/([^/]+)\/logs\/[1-9][0-9]{0,15}$/;

/**
 * A running job's log part: `ci/<repo>/logs/<job id>/parts/<seq>`, what the runner uploads while
 * the job runs (repo's live log), MAX_LOG_PART bytes at most, read back LIVE_PAGE at a time.
 */
const PART_KEY =
  /^ci\/([^/]+)\/logs\/[1-9][0-9]{0,15}\/parts\/(?:0|[1-9][0-9]{0,4})$/;

/** Most bytes of one live log part (main's MAX_LOG_PART). */
export const MAX_LOG_PART = 1024 * 1024;
/** Most parts one /logs/parts reads: one R2 get each (main's LIVE_PAGE). */
export const LIVE_PAGE = 6;

/** A run attempt's logs ZIP's key: `ci/<repo>/logs-zip/<run id>/<attempt>`. */
const ZIP_KEY = /^ci\/([^/]+)\/logs-zip\/[1-9][0-9]{0,15}\/[1-9][0-9]{0,5}$/;

/** Most jobs one logs ZIP holds: a run's own cap (repo's MAX_JOBS). */
export const MAX_ZIP_JOBS = 256;
/** Most keys one /logs/delete takes: R2's own limit for one batched delete. */
export const MAX_LOG_DELETE = 1000;
/** Most characters of a job's name (repo's cap on a job's name). */
const MAX_JOB_NAME = 255;

const PURPOSES: readonly Purpose[] = ["log"];

const bad = (message: string) => new HttpError({ status: 400, message });
const outside = (message: string) =>
  new HttpError({ status: 403, type: "grant-scope", message });

/** The log `key` names, if it's the one log the grant names, under the grant's own repository. */
function grantedLog(v: Verified, key: unknown): string {
  if (typeof key !== "string") throw bad("Not a log's key");
  const m = LOG_KEY.exec(key) ?? PART_KEY.exec(key);
  if (m === null) throw bad("Not a log's key");
  if (
    m[1] !== v.claim.repo ||
    v.scope.keys.length !== 1 ||
    v.scope.keys[0] !== key
  )
    throw outside(`${key} isn't the grant's log`);
  return key;
}

const isCount = (v: unknown, most: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= most;

/**
 * POST /logs/put, once its framed head is read (service.ts logPutRoute): the head ({grant, scope,
 * key, bytes}) verified, then the log's bytes (`rest`) streamed to R2 at its key through `sized`. A retried upload
 * replaces the log: a job has one, and the runner's last word is the one kept.
 */
export async function storeLog(
  head: unknown,
  rest: ReadableStream<Uint8Array>,
  ctx: LogsContext,
  sized: (bytes: number) => SizedStream,
): Promise<Response> {
  const v = await verifyGranted(head, ctx.keys, PURPOSES);
  const key = grantedLog(v, Reflect.get(Object(head), "key"));
  if (v.claim.write !== v.claim.repo) throw outside("The grant writes no log");
  const bytes: unknown = Reflect.get(Object(head), "bytes");
  if (!isCount(bytes, MAX_LOG))
    throw bad(`A log stores 0 to ${String(MAX_LOG)} bytes`);
  if (PART_KEY.test(key) && bytes > MAX_LOG_PART)
    throw bad(`A log part stores 0 to ${String(MAX_LOG_PART)} bytes`);
  // R2 takes a stream of a known length; `sized` checks the bytes match it (workerd's FixedLengthStream).
  const fixed = sized(bytes);
  // Both at once: a body shorter or longer than `bytes` fails the pipe and the put together, and
  // neither rejection is left unhandled.
  const [stored] = await Promise.all([
    ctx.packs.put(key, fixed.readable, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    }),
    rest.pipeTo(fixed.writable),
  ]);
  return Response.json({ key, bytes: stored.size });
}

/**
 * POST /logs/range {grant, scope, key, from, length}: at most MAX_LOG_RANGE bytes of the log from
 * byte `from`, as they're stored (a range may end inside a character; the reader cuts it), with the
 * whole log's size in LOG_SIZE_HEADER. 404 for a log not stored; 416 for `from` past its end.
 */
export async function logRangeRoute(
  body: unknown,
  ctx: LogsContext,
): Promise<Response> {
  const v = await verifyGranted(body, ctx.keys, PURPOSES);
  const field = (name: string): unknown => Reflect.get(Object(body), name);
  const key = grantedLog(v, field("key"));
  const from = field("from");
  const length = field("length");
  if (!isCount(from, MAX_LOG)) throw bad("from isn't a byte of a log");
  if (!isCount(length, MAX_LOG_RANGE) || length === 0)
    throw bad(`A range reads 1 to ${String(MAX_LOG_RANGE)} bytes`);
  let found: StoredLog | null;
  try {
    found = await ctx.packs.get(key, { range: { offset: from, length } });
  } catch (e) {
    // R2 refuses a range that starts past the object's end with InvalidRange (10039), which its
    // binding appends to the message. Anything else is R2 failing, never the log's end.
    if (e instanceof Error && e.message.includes(INVALID_RANGE))
      throw new HttpError({
        status: 416,
        type: "range",
        message: `${key} has no byte ${String(from)}`,
      });
    throw new HttpError({
      status: 502,
      message: `${key} couldn't be read: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (found === null)
    throw new HttpError({ status: 404, message: `${key} isn't stored` });
  return new Response(found.body, {
    headers: {
      "content-type": "application/octet-stream",
      [LOG_SIZE_HEADER]: String(found.size),
    },
  });
}

/**
 * POST /logs/get {grant, scope, key}: the whole stored log, streamed with its length (at most
 * MAX_LOG, so a download is a bounded read nothing buffers). 404 for a log not stored.
 */
export async function logGetRoute(
  body: unknown,
  ctx: LogsContext,
): Promise<Response> {
  const v = await verifyGranted(body, ctx.keys, PURPOSES);
  const key = grantedLog(v, Reflect.get(Object(body), "key"));
  const found = await ctx.packs.get(key);
  if (found === null)
    throw new HttpError({ status: 404, message: `${key} isn't stored` });
  return new Response(found.body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(found.size),
      [LOG_SIZE_HEADER]: String(found.size),
    },
  });
}

/**
 * POST /logs/delete {grant, scope, keys}: the logs and logs ZIPs `keys` names deleted from R2 in one
 * batched call. Under a `log` grant that writes its own repository, whose scope's keys are exactly
 * `keys`, each a job's log (`ci/<repo>/logs/<job>`) or a logs ZIP (`ci/<repo>/logs-zip/<run>/<attempt>`)
 * of that repository, 1 to MAX_LOG_DELETE of them, none twice. A key already gone is no error (R2's
 * delete isn't). 400 for a body that isn't one; 403 for keys the grant doesn't name.
 */
export async function logDeleteRoute(
  body: unknown,
  ctx: LogsContext,
): Promise<Response> {
  const v = await verifyGranted(body, ctx.keys, PURPOSES);
  const repo = v.claim.repo;
  if (v.claim.write !== repo) throw outside("The grant deletes no logs");
  const raw: unknown = Reflect.get(Object(body), "keys");
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LOG_DELETE)
    throw bad(`A delete takes 1 to ${String(MAX_LOG_DELETE)} keys`);
  const keys: string[] = [];
  for (const k of raw) {
    if (
      typeof k !== "string" ||
      (LOG_KEY.exec(k)?.[1] ??
        PART_KEY.exec(k)?.[1] ??
        ZIP_KEY.exec(k)?.[1]) !== repo
    )
      throw bad("Not a log, log part or logs ZIP of this repository");
    keys.push(k);
  }
  const named = new Set(keys);
  const scoped = new Set(v.scope.keys);
  if (
    named.size !== keys.length ||
    scoped.size !== v.scope.keys.length ||
    named.size !== scoped.size ||
    !keys.every((k) => scoped.has(k))
  )
    throw outside("The keys aren't the grant's keys");
  await ctx.packs.delete(keys);
  return Response.json({ deleted: keys.length });
}

/**
 * POST /logs/parts {grant, scope, keys}: a running job's live log parts, read in the order named, one
 * R2 get each: 1 to LIVE_PAGE part keys of the grant's repository, exactly its scope's keys. A part
 * not stored (its put failed or hasn't landed) reads as "", as main's reader skipped it.
 * `{texts}`, one per key.
 */
export async function logPartsRoute(
  body: unknown,
  ctx: LogsContext,
): Promise<Response> {
  const v = await verifyGranted(body, ctx.keys, PURPOSES);
  const raw: unknown = Reflect.get(Object(body), "keys");
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > LIVE_PAGE)
    throw bad(`A read takes 1 to ${String(LIVE_PAGE)} parts`);
  const keys: string[] = [];
  for (const k of raw) {
    if (typeof k !== "string" || PART_KEY.exec(k)?.[1] !== v.claim.repo)
      throw bad("Not a log part of this repository");
    keys.push(k);
  }
  if (
    keys.length !== v.scope.keys.length ||
    !keys.every((k, i) => v.scope.keys[i] === k)
  )
    throw outside("The keys aren't the grant's keys");
  const texts = await Promise.all(
    keys.map(async (k) => {
      const found = await ctx.packs.get(k);
      return found === null ? "" : await new Response(found.body).text();
    }),
  );
  return Response.json({ texts });
}

/** A logs ZIP to build, as its grant allows it: the ZIP's key and its jobs, in order. */
export interface ZipPlan {
  readonly key: string;
  readonly jobs: readonly LogsZipJob[];
}

/** One job of a ZIP request, if it's one: a log's key under `repo`, a name, a time. */
function zipJob(raw: unknown, repo: string): LogsZipJob | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const key: unknown = Reflect.get(raw, "key");
  const name: unknown = Reflect.get(raw, "name");
  const at: unknown = Reflect.get(raw, "at");
  if (
    typeof key !== "string" ||
    LOG_KEY.exec(key)?.[1] !== repo ||
    typeof name !== "string" ||
    name.length > MAX_JOB_NAME ||
    !isCount(at, Number.MAX_SAFE_INTEGER)
  )
    return undefined;
  return { key, name, at };
}

/**
 * POST /logs/zip's body (LogsZipRequest), checked against its verified `log` grant: one that
 * writes its own repository, whose scope's keys are exactly the ZIP's key and each job's log key,
 * every one under that repository. So a grant repo minted for one attempt's ZIP reads those logs
 * and writes that ZIP, and nothing else. 400 for a body that isn't one; 403 for keys the grant
 * doesn't name.
 */
export function zipOf(v: Verified, body: unknown): ZipPlan {
  const repo = v.claim.repo;
  if (v.claim.write !== repo) throw outside("The grant writes no logs ZIP");
  const key: unknown = Reflect.get(Object(body), "key");
  if (typeof key !== "string" || ZIP_KEY.exec(key)?.[1] !== repo)
    throw bad("Not this repository's logs ZIP key");
  const raw: unknown = Reflect.get(Object(body), "jobs");
  if (!Array.isArray(raw) || raw.length > MAX_ZIP_JOBS)
    throw bad(`A logs ZIP takes 0 to ${String(MAX_ZIP_JOBS)} jobs`);
  const jobs: LogsZipJob[] = [];
  for (const r of raw) {
    const job = zipJob(r, repo);
    if (job === undefined) throw bad("Not a job's log of this repository");
    jobs.push(job);
  }
  const named = new Set([key, ...jobs.map((j) => j.key)]);
  const scoped = new Set(v.scope.keys);
  if (
    named.size !== jobs.length + 1 ||
    scoped.size !== v.scope.keys.length ||
    named.size !== scoped.size ||
    ![...named].every((k) => scoped.has(k))
  )
    throw outside("The ZIP and its logs aren't the grant's keys");
  return { key, jobs };
}
