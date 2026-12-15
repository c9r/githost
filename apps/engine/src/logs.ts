// EngineService's CI log routes (program design/ci.md, "Logs"): a job's log stored whole once its
// runner uploads it, and read back a bounded range at a time. Logs live under `ci/<repo>/logs/<job>`
// in the engine's bucket, beside `packs/` and `tmp/` and never under them, so collection, which
// lists and deletes only `packs/<repo>/`, can't reach one. Each route verifies a `log` grant from
// repo: its scope's `keys` is the one log it may touch, bound by the grant's digest, and a put's
// grant also writes its own repository (`write` is the grant's repo).
//
// Calls, each fixed: put 1; range 1; get 1.

import type { IssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Purpose } from "./engine.ts";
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

const PURPOSES: readonly Purpose[] = ["log"];

const bad = (message: string) => new HttpError({ status: 400, message });
const outside = (message: string) =>
  new HttpError({ status: 403, type: "grant-scope", message });

/** The log `key` names, if it's the one log the grant names, under the grant's own repository. */
function grantedLog(v: Verified, key: unknown): string {
  if (typeof key !== "string") throw bad("Not a log's key");
  const m = LOG_KEY.exec(key);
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
