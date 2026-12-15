// EngineService's pack routes (program design/repo-packs.md, "EngineService"): the streams and the
// storage calls repo makes outside any repository's Container. Each verifies its pack grant first
// (grants.ts), then touches only what the grant names. Copied from the gateway's git.ts
// (streamPacks, enginePack) and internal.ts (delete, list), minus the side-band framing, which git
// does now.
//
// Calls, each fixed: concat ≤ MAX_CONCAT R2 gets; tmp 2 (the get, then the delete); delete 1; list 1;
// put 1.

import type { R2Bucket } from "@cloudflare/workers-types";
import type { IssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { ListPage, Purpose } from "./engine.ts";
import { readFramed } from "./engine-domain.ts";
import { type Verified, verifyGranted } from "./grants.ts";
import { storeLog } from "./logs.ts";
import { packKey, readEntries, readWhole } from "./packstore.ts";
import { MAX_CONCAT } from "./routes.ts";
import { PackConcat } from "./wire.ts";

/** Most packs a streamed clone concatenates (the route table's, src/routes.ts). */
export { MAX_CONCAT };
/** Most keys one delete takes (R2's own limit for a batched delete). */
export const MAX_DELETE = 1000;
/** Most bytes one put stores: a server-side commit's pack (git's own push cap). */
export const MAX_PUT = 100 * 1024 * 1024;
/** Objects a page of the orphan sweep lists. */
const LIST_PAGE = 1000;

const bad = (message: string) => new HttpError({ status: 400, message });
const outside = (message: string) =>
  new HttpError({ status: 403, type: "grant-scope", message });

/** A route's purposes: what a grant must be for. Collection is repo's background work: a job. */
const PURPOSES: Readonly<Record<string, readonly Purpose[]>> = {
  concat: ["fetch"],
  tmp: ["fetch"],
  delete: ["job"],
  list: ["job"],
  put: ["push"],
};

/** `/packs/<route>`: the route's answer, or an HttpError thrown. */
export async function packsRoute(
  route: string,
  body: unknown,
  ctx: { packs: R2Bucket; keys: IssuerKeys },
): Promise<Response> {
  const purposes = PURPOSES[route];
  if (purposes === undefined)
    throw new HttpError({ status: 404, message: "Not found" });
  const v = await verifyGranted(body, ctx.keys, purposes);
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  switch (route) {
    case "concat":
      return concat(ctx.packs, v, field("packs"), field("objects"));
    case "tmp":
      return tmp(ctx.packs, v, field("key"));
    case "delete":
      return Response.json(await deleteKeys(ctx.packs, v, field("keys")));
    default:
      return Response.json(await list(ctx.packs, v, field("cursor")));
  }
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

/** The storage key a pack key sits under: `r7` of `r7/….pack`. */
const prefixOf = (key: string): string => key.slice(0, key.indexOf("/"));

/**
 * POST /packs/concat: the grant's packs back to back as one pack, its header summing `objects`
 * and a new SHA-1 trailer, with no inflation and constant memory. `packs` must be the scope's
 * keys, each under a prefix it may read.
 */
function concat(
  packs: R2Bucket,
  v: Verified,
  keys: unknown,
  objects: unknown,
): Response {
  if (!isStrings(keys) || keys.length === 0 || keys.length > MAX_CONCAT)
    throw bad(`A concat takes 1 to ${String(MAX_CONCAT)} packs`);
  if (
    typeof objects !== "number" ||
    !Number.isSafeInteger(objects) ||
    objects < 0 ||
    objects >= 2 ** 32
  )
    throw bad("objects isn't a pack's object count");
  const live = new Set(v.scope.keys);
  const read = new Set(v.scope.read);
  for (const k of keys)
    if (!live.has(k) || !read.has(prefixOf(k)))
      throw outside(`${k} isn't one of the grant's packs`);
  return new Response(concatenated(packs, keys, objects), {
    headers: { "content-type": "application/x-git-packfile" },
  });
}

/** `keys`' entries under one header and trailer (the gateway's streamPacks, unframed). */
function concatenated(
  packs: R2Bucket,
  keys: readonly string[],
  objects: number,
): ReadableStream<Uint8Array> {
  const concat = new PackConcat(objects);
  let i = 0;
  let cur: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(concat.header);
      },
      async pull(c) {
        for (;;) {
          if (cur === null) {
            const key = keys[i++];
            if (key === undefined) {
              c.enqueue(concat.finish());
              return c.close();
            }
            cur = readEntries(packs, key).getReader();
          }
          const { done, value } = await cur.read();
          if (done) {
            cur = null;
            continue;
          }
          concat.update(value);
          c.enqueue(value);
          return;
        }
      },
      async cancel() {
        await cur?.cancel();
      },
    },
    { highWaterMark: 1 },
  );
}

/** An engine-built fetch pack's key: `<repo>/fetch-<id>.pack` (main.rs upload_pack). */
const TMP_KEY = /^[^/]+\/fetch-[A-Za-z0-9-]+\.pack$/;

/**
 * POST /packs/tmp: the pack EngineDomain's upload-pack built for this fetch, streamed whole, then
 * deleted (on cancel too). Only the grant's own repository's.
 */
function tmp(packs: R2Bucket, v: Verified, key: unknown): Response {
  if (typeof key !== "string" || !TMP_KEY.test(key))
    throw bad("Not a fetch pack's key");
  if (prefixOf(key) !== v.claim.repo)
    throw outside("The fetch pack is another repository's");
  let body: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const drop = (): Promise<void> =>
    packs.delete(packKey(key)).catch(() => undefined);
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        body ??= readWhole(packs, key).getReader();
        const { done, value } = await body.read().catch(async (e: unknown) => {
          await drop();
          throw e;
        });
        if (value !== undefined) c.enqueue(value);
        if (done) {
          // Gone before the reader sees the end: nothing outlives the response.
          await drop();
          c.close();
        }
      },
      async cancel() {
        await body?.cancel();
        await drop();
      },
    },
    { highWaterMark: 1 },
  );
  return new Response(stream, {
    headers: { "content-type": "application/x-git-packfile" },
  });
}

/** The prefix a collection grant may change: its write prefix, which must be its repository. */
function writePrefix(v: Verified): string {
  if (v.claim.write === null || v.claim.write !== v.claim.repo)
    throw outside("The grant writes nowhere");
  return v.claim.write;
}

/** POST /packs/delete: collection, of keys under the grant's write prefix only, in one call. */
async function deleteKeys(
  packs: R2Bucket,
  v: Verified,
  keys: unknown,
): Promise<{ deleted: number }> {
  const prefix = writePrefix(v);
  if (!isStrings(keys) || keys.length > MAX_DELETE)
    throw bad(`A delete takes at most ${String(MAX_DELETE)} keys`);
  for (const k of keys)
    if (prefixOf(k) !== prefix || !k.endsWith(".pack"))
      throw outside(`${k} isn't one of this repository's packs`);
  if (keys.length > 0) await packs.delete(keys.map(packKey));
  return { deleted: keys.length };
}

/** A stored pack's key: `<repo>/<name>.pack`, one segment under the prefix. */
const PACK_KEY = /^[^/]+\/[A-Za-z0-9._-]+\.pack$/;

/**
 * POST /packs/put: the framed head (PutRequest) verified, then the pack's bytes streamed to R2 at
 * its key, which must sit under the push grant's write prefix (its own repository) and not exist.
 */
export async function putRoute(
  body: ReadableStream<Uint8Array>,
  ctx: { packs: R2Bucket; keys: IssuerKeys },
): Promise<Response> {
  const { head, rest } = await readFramed(body);
  const v = await verifyGranted(head, ctx.keys, PURPOSES.put ?? []);
  const key: unknown = Reflect.get(Object(head), "key");
  const bytes: unknown = Reflect.get(Object(head), "bytes");
  if (typeof key !== "string" || !PACK_KEY.test(key))
    throw bad("Not a pack's key");
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 32 ||
    bytes > MAX_PUT
  )
    throw bad(`A put stores 32 to ${String(MAX_PUT)} bytes`);
  if (v.claim.write === null || prefixOf(key) !== v.claim.write)
    throw outside(`${key} isn't under the grant's write prefix`);
  const sized = new FixedLengthStream(bytes);
  const piped = rest.pipeTo(sized.writable);
  const stored = await ctx.packs.put(packKey(key), sized.readable, {
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  await piped;
  if (stored === null)
    throw new HttpError({
      status: 409,
      type: "exists",
      message: `${key} is already stored`,
    });
  return Response.json({ key, bytes: stored.size });
}

/** POST /logs/put: the framed head read, then the log stored (logs.ts storeLog). */
export async function logPutRoute(
  body: ReadableStream<Uint8Array>,
  ctx: { packs: R2Bucket; keys: IssuerKeys },
): Promise<Response> {
  const { head, rest } = await readFramed(body);
  return storeLog(head, rest, ctx, (bytes) => new FixedLengthStream(bytes));
}

/** Where stored packs live in R2 (packstore.ts packKey). */
const STORED = "packs/";

/** POST /packs/list: one page of the repository's stored packs, for the orphan sweep. */
async function list(
  packs: R2Bucket,
  v: Verified,
  cursor: unknown,
): Promise<ListPage> {
  const prefix = writePrefix(v);
  if (cursor !== null && typeof cursor !== "string")
    throw bad("cursor isn't a string or null");
  const root = `${STORED}${prefix}/`;
  const page = await packs.list({
    prefix: root,
    limit: LIST_PAGE,
    ...(cursor === null ? {} : { cursor }),
  });
  return {
    objects: page.objects.map((o) => ({
      key: o.key.slice(STORED.length),
      uploaded: o.uploaded.getTime(),
      size: o.size,
    })),
    cursor: page.truncated ? page.cursor : null,
  };
}
