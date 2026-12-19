// EngineService's pack routes (program design/repo-packs.md, "EngineService"): the streams and the
// storage calls repo makes outside any repository's Container. Each verifies its pack grant first
// (grants.ts), then touches only what the grant names. Copied from the gateway's git.ts
// (streamPacks) and internal.ts (delete, list), minus the side-band framing, which git does now.
// An engine-built fetch pack never passes here: the engine streams it as it writes it.
//
// Calls, each fixed: concat ≤ MAX_CONCAT_GETS R2 gets; delete 1; list 1; put ≤ 2 (the pack, and its index when it has one).

import type { R2Bucket } from "@cloudflare/workers-types";
import type { IssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import {
  type ListPage,
  MAX_TAIL_BYTES,
  type PartedPack,
  type Purpose,
} from "./engine.ts";
import { readFramed } from "./engine-domain.ts";
import { type Verified, verifyGranted } from "./grants.ts";
import { storeLog } from "./logs.ts";
import {
  ROOT_LINE,
  indexKey,
  packKey,
  packOfIndex,
  readEntries,
  readPartedEntries,
  validReachKey,
  validRootsKey,
} from "./packstore.ts";
import { MAX_CONCAT, MAX_CONCAT_GETS } from "./routes.ts";
import { splitAt } from "./split-stream.ts";

/** Most packs a streamed clone concatenates (the route table's, src/routes.ts). */
export { MAX_CONCAT, concatenated, tailOf };
/** Most keys one delete takes (R2's own limit for a batched delete). */
export const MAX_DELETE = 1000;

/** Most keys one R2 delete takes. */
const R2_DELETE = 1000;
/** Most bytes one put stores: a server-side commit's pack (git's own push cap). */
export const MAX_PUT = 100 * 1024 * 1024;
/**
 * The bounds of a put pack's index: a version 2 index of no objects (8 header bytes, the 1,024 of
 * its fan-out and two checksums) up to one of ~37k, far past a commit of MAX_EDITS files.
 */
export const MIN_INDEX = 1072;
export const MAX_INDEX = 1024 * 1024;
/** Objects a page of the orphan sweep lists. */
const LIST_PAGE = 1000;

const bad = (message: string) => new HttpError({ status: 400, message });
const outside = (message: string) =>
  new HttpError({ status: 403, type: "grant-scope", message });

/** A route's purposes: what a grant must be for. Collection is repo's background work: a job. */
const PURPOSES: Readonly<Record<string, readonly Purpose[]>> = {
  concat: ["fetch"],
  delete: ["job"],
  list: ["job"],
  // A push's pack; a reclaim job's roots, under the job's grant (repo's reclaim-ops.ts).
  put: ["push", "job"],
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
    case "delete":
      return Response.json(await deleteKeys(ctx.packs, v, field("keys")));
    default:
      return Response.json(
        await list(ctx.packs, v, field("cursor"), field("area")),
      );
  }
}

/**
 * POST /packs/concat, framed (its head the request, then a tail's bytes): the grant's packs, then
 * the tail's entries, under one header and trailer. The tail is checked whole first (tailOf).
 */
export async function concatTailRoute(
  body: ReadableStream<Uint8Array>,
  ctx: { packs: R2Bucket; keys: IssuerKeys },
): Promise<Response> {
  const { head, rest } = await readFramed(body);
  const v = await verifyGranted(head, ctx.keys, PURPOSES.concat ?? []);
  const field = (name: string): unknown =>
    typeof head === "object" && head !== null
      ? Reflect.get(head, name)
      : undefined;
  const tail = await tailOf(await readAll(rest, MAX_TAIL_BYTES));
  return concat(ctx.packs, v, field("packs"), field("objects"), tail);
}

/** At most `max` bytes of `body`, as the chunks they came in (never joined); a 413 past them. */
async function readAll(
  body: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array[]> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError({
        status: 413,
        type: "tail-too-large",
        message: `A tail is at most ${String(max)} bytes`,
      });
    }
    chunks.push(value);
  }
}

/** A tail's entries, as views into the chunks it came in, and their count. */
interface Tail {
  readonly entries: readonly Uint8Array[];
  readonly objects: number;
}

/** Views of bytes `from`..`to` of `chunks` taken as one run: no byte copied. */
function spanOf(
  chunks: readonly Uint8Array[],
  from: number,
  to: number,
): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (const c of chunks) {
    const start = Math.max(from - at, 0);
    const end = Math.min(to - at, c.byteLength);
    if (start < end) out.push(c.subarray(start, end));
    at += c.byteLength;
  }
  return out;
}

/** Bytes `from`..`to` of `chunks` taken as one run, copied: for a header or a trailer. */
function bytesOf(
  chunks: readonly Uint8Array[],
  from: number,
  to: number,
): Uint8Array {
  const out = new Uint8Array(to - from);
  let at = 0;
  for (const part of spanOf(chunks, from, to)) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * `chunks` checked as one whole version 2 pack, its trailer the SHA-1 of what precedes it, hashed
 * as the chunks are with no copy: its entries and count, spliced after the packs. Its entries
 * aren't parsed: the engine wrote them (tail.rs), and git's index-pack checks each as it reads.
 */
async function tailOf(chunks: readonly Uint8Array[]): Promise<Tail> {
  const length = chunks.reduce((n, c) => n + c.byteLength, 0);
  const head = bytesOf(chunks, 0, Math.min(12, length));
  const view = new DataView(head.buffer);
  if (
    length < 32 ||
    view.getUint32(0) !== 0x5041434b ||
    view.getUint32(4) !== 2
  )
    throw bad("The tail isn't a version 2 pack");
  const hash = new crypto.DigestStream("SHA-1");
  const hashing = hash.getWriter();
  for (const part of spanOf(chunks, 0, length - 20)) await hashing.write(part);
  await hashing.close();
  const sum = new Uint8Array(await hash.digest);
  const trailer = bytesOf(chunks, length - 20, length);
  if (!sum.every((b, i) => b === trailer[i]))
    throw bad("The tail's trailer isn't its checksum");
  return {
    entries: spanOf(chunks, 12, length - 20),
    objects: view.getUint32(8),
  };
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

/** A parted pack as a concat names it: a cover's prefix, its part count, its total bytes. */
function isParted(v: unknown): v is PartedPack {
  if (typeof v !== "object" || v === null) return false;
  const prefix: unknown = Reflect.get(v, "prefix");
  const parts: unknown = Reflect.get(v, "parts");
  const total: unknown = Reflect.get(v, "total");
  return (
    typeof prefix === "string" &&
    PARTED_PREFIX.test(prefix) &&
    typeof parts === "number" &&
    Number.isSafeInteger(parts) &&
    parts > 0 &&
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total >= 32
  );
}

/** A parted pack's prefix: a cover's, `<repo>/cover-<ms>-<uuid>` (cover-flight.md). */
const PARTED_PREFIX = /^[^/]+\/cover-[A-Za-z0-9-]+$/;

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
  tail?: Tail,
): Response {
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_CONCAT_GETS ||
    !keys.every((k) => typeof k === "string" || isParted(k))
  )
    throw bad(`A concat takes 1 to ${String(MAX_CONCAT_GETS)} packs`);
  const entries: readonly (string | PartedPack)[] = keys;
  const gets = entries.reduce(
    (n, k) => n + (typeof k === "string" ? 1 : k.parts),
    0,
  );
  if (gets > MAX_CONCAT_GETS)
    throw bad(
      `A concat reads at most ${String(MAX_CONCAT_GETS)} objects; this one ${String(gets)}`,
    );
  if (
    typeof objects !== "number" ||
    !Number.isSafeInteger(objects) ||
    objects < 0 ||
    objects + (tail?.objects ?? 0) >= 2 ** 32
  )
    throw bad("objects isn't a pack's object count");
  const live = new Set(v.scope.keys);
  const read = new Set(v.scope.read);
  for (const e of entries) {
    const k = typeof e === "string" ? e : e.prefix;
    if (!live.has(k) || !read.has(prefixOf(k)))
      throw outside(`${k} isn't one of the grant's packs`);
  }
  return new Response(concatenated(packs, entries, objects, tail), {
    headers: { "content-type": "application/x-git-packfile" },
  });
}

/**
 * `keys`' entries under one header and trailer (the gateway's streamPacks, unframed): a header with
 * their summed count, each pack's entries (its own header and trailer left out), then a trailer
 * hashed as the bytes pass. Each 1 MiB slice is hashed natively (crypto.DigestStream), never in
 * wasm, which cost the gateway 2.1 s a GiB; this costs 1.3 s (engine.ts STREAM_CPU_MS_PER_GIB), and
 * repo keeps the packs' bytes under MAX_STREAM_BYTES, so the stream fits the Worker's CPU limit.
 */
function concatenated(
  packs: R2Bucket,
  keys: readonly (string | PartedPack)[],
  objects: number,
  tail?: Tail,
): ReadableStream<Uint8Array> {
  const hash = new crypto.DigestStream("SHA-1");
  const hashing = hash.getWriter();
  const all = objects + (tail?.objects ?? 0);
  const header = packHeader(all);
  let tailed = 0;
  let i = 0;
  let cur: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // One line when it ends, however it ends: a clone stream's end is logged nowhere else.
  const started = Date.now();
  let sent = header.byteLength;
  const first = keys[0];
  const what = `concat ${typeof first === "string" ? first : (first?.prefix ?? "?")}${keys.length > 1 ? ` and ${String(keys.length - 1)} more` : ""}${tail === undefined ? "" : `, a tail of ${String(tail.objects)} objects`}`;
  const ended = (how: string): void => {
    console.log(
      `${what}: ${how} after ${String(sent)} bytes of ${String(all)} objects, in ${String(Date.now() - started)} ms`,
    );
  };
  return new ReadableStream<Uint8Array>(
    {
      async start(c) {
        c.enqueue(header);
        await hashing.write(header);
      },
      async pull(c) {
        try {
          for (;;) {
            if (cur === undefined) {
              const key = keys[i++];
              const entry =
                key === undefined ? tail?.entries[tailed++] : undefined;
              if (entry !== undefined) {
                // The tail's entries, after every pack's, chunk by chunk as they came.
                await hashing.write(entry);
                sent += entry.byteLength;
                c.enqueue(entry);
                return;
              }
              if (key === undefined) {
                await hashing.close();
                const trailer = new Uint8Array(await hash.digest);
                sent += trailer.byteLength;
                c.enqueue(trailer);
                ended("ended");
                return c.close();
              }
              cur = (
                typeof key === "string"
                  ? readEntries(packs, key)
                  : readPartedEntries(packs, key.prefix, key.parts, key.total)
              ).getReader();
            }
            const { done, value } = await cur.read();
            if (done) {
              cur = undefined;
              continue;
            }
            // Hashed before it's handed on, so the hash never reads bytes the stream has let go of.
            await hashing.write(value);
            sent += value.byteLength;
            c.enqueue(value);
            return;
          }
        } catch (e) {
          ended(`failed (${e instanceof Error ? e.message : String(e)})`);
          throw e;
        }
      },
      async cancel(reason) {
        ended(
          `cancelled (${reason instanceof Error ? reason.message : String(reason)})`,
        );
        await cur?.cancel(reason);
        await hashing.abort(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 1 },
  );
}

/** A version 2 pack's header for `objects` entries. */
function packHeader(objects: number): Uint8Array {
  const h = new Uint8Array(12);
  h.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
  new DataView(h.buffer).setUint32(8, objects);
  return h;
}

/** The prefix a collection grant may change: its write prefix, which must be its repository. */
function writePrefix(v: Verified): string {
  if (v.claim.write === null || v.claim.write !== v.claim.repo)
    throw outside("The grant writes nowhere");
  return v.claim.write;
}

/** POST /packs/delete: collection, of keys under the grant's write prefix only, each pack's index with it, in one or two calls. */
async function deleteKeys(
  packs: R2Bucket,
  v: Verified,
  keys: unknown,
): Promise<{ deleted: number }> {
  const prefix = writePrefix(v);
  if (!isStrings(keys) || keys.length > MAX_DELETE)
    throw bad(`A delete takes at most ${String(MAX_DELETE)} keys`);
  // A segment's and a flight part's R2 key is its own: under the area, then the repository.
  const segment = (k: string): boolean =>
    (k.startsWith(`search/${prefix}/`) && SEGMENT_KEY.test(k)) ||
    (k.startsWith(`flights/${prefix}/`) && FLIGHT_PART_KEY.test(k));
  for (const k of keys)
    if (
      !segment(k) &&
      (prefixOf(k) !== prefix ||
        !(
          k.endsWith(".pack") ||
          COVER_PART_KEY.test(k) ||
          validRootsKey(k) ||
          validReachKey(k)
        ))
    )
      throw outside(
        `${k} isn't one of this repository's packs, segments or flight parts`,
      );
  // A segment's R2 key is its own (egress.ts); a pack's sits under packs/ (packKey).
  const stored = keys.flatMap((k) => {
    if (segment(k)) return [k];
    const index = indexKey(k);
    return index === undefined ? [packKey(k)] : [packKey(k), packKey(index)];
  });
  for (let i = 0; i < stored.length; i += R2_DELETE)
    await packs.delete(stored.slice(i, i + R2_DELETE));
  return { deleted: keys.length };
}

/** A part of a cover built as a flight: `<repo>/cover-<name>/<n>`, under packs/ (egress.ts). */
const COVER_PART_KEY = /^[^/]+\/cover-[A-Za-z0-9-]{1,80}\/([0-9]|[1-3][0-9])$/;

/** A code search segment's key, which is its R2 key (search.rs key_name; egress.ts). */
const SEGMENT_KEY = /^search\/[^/]+\/[A-Za-z0-9-]+\.seg$/;

/** A flight's part, which is its R2 key: `flights/<repo>/<flight>/<part>` (clone-via-r2.md). */
const FLIGHT_PART_KEY = /^flights\/[^/]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/;

/** A stored pack's key: `<repo>/<name>.pack`, one segment under the prefix. */
const PACK_KEY = /^[^/]+\/[A-Za-z0-9._-]+\.pack$/;

/**
 * POST /packs/put: the framed head (PutRequest) verified, then the pack's bytes streamed to R2 at
 * its key, which must sit under the push grant's write prefix (its own repository) and not exist.
 * With `index`, its index comes first in the body (or, with `indexAfter`, last: a pack made as it
 * streams knows its index only at its end) and is stored beside the pack once the pack is:
 * so no reader indexes it (engine-reads.md I1), and none sees an index without its pack.
 */
export async function putRoute(
  body: ReadableStream<Uint8Array>,
  ctx: { packs: R2Bucket; keys: IssuerKeys },
): Promise<Response> {
  const { head, rest } = await readFramed(body);
  const v = await verifyGranted(head, ctx.keys, PURPOSES.put ?? []);
  const key: unknown = Reflect.get(Object(head), "key");
  const bytes: unknown = Reflect.get(Object(head), "bytes");
  const index: unknown = Reflect.get(Object(head), "index");
  const after = Reflect.get(Object(head), "indexAfter") === true;
  const roots = typeof key === "string" && validRootsKey(key);
  if (typeof key !== "string" || !(roots || PACK_KEY.test(key)))
    throw bad("Not a pack's key, or a job's roots");
  if (
    index !== undefined &&
    (roots ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < MIN_INDEX ||
      index > MAX_INDEX)
  )
    throw bad(
      `A pack's index is ${String(MIN_INDEX)} to ${String(MAX_INDEX)} bytes, and only a pack has one`,
    );
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes > MAX_PUT ||
    (roots ? bytes % ROOT_LINE !== 0 : bytes < 32)
  )
    throw bad(
      roots
        ? "A job's roots are whole lines"
        : `A put stores 32 to ${String(MAX_PUT)} bytes`,
    );
  // A pack comes under a push grant, a job's roots under its job grant.
  if ((v.claim.purpose === "job") !== roots)
    throw outside(`A ${v.claim.purpose} grant doesn't store ${key}`);
  if (v.claim.write === null || prefixOf(key) !== v.claim.write)
    throw outside(`${key} isn't under the grant's write prefix`);
  if (after && typeof index !== "number")
    throw bad("Only an index can follow its pack");
  const split =
    typeof index === "number" && !after
      ? await splitAt(rest, index).catch(() => {
          throw bad("The body ended inside the pack's index");
        })
      : undefined;
  if (split !== undefined && !(await wholeIndex(split.first)))
    throw bad("Not a version 2 pack index, or not whole");
  // An index that follows its pack: the body's last `index` bytes, kept as the pack's pass.
  const trailing =
    after && typeof index === "number" ? new Uint8Array(index) : undefined;
  // Kept by the transform below: the pack's bytes passed, the index's, and whether more came.
  const passed = { took: 0, had: 0, over: false };
  // The pack's last 20 bytes, its checksum, kept as it streams: the index must name it.
  let trailer = new Uint8Array(0);
  const source = (split?.rest ?? rest).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(input, c) {
        let chunk = input;
        if (trailing !== undefined) {
          const pack = Math.max(0, Math.min(chunk.length, bytes - passed.took));
          const tail = chunk.subarray(pack);
          const fits = tail.subarray(0, trailing.length - passed.had);
          passed.over ||= fits.length < tail.length;
          trailing.set(fits, passed.had);
          passed.had += fits.length;
          passed.took += pack;
          chunk = chunk.subarray(0, pack);
          if (chunk.length === 0) return;
        }
        if (split === undefined && trailing === undefined)
          return c.enqueue(chunk);
        const joined = new Uint8Array(trailer.length + chunk.length);
        joined.set(trailer, 0);
        joined.set(chunk, trailer.length);
        trailer = joined.slice(Math.max(0, joined.length - 20));
        c.enqueue(chunk);
      },
    }),
  );
  const sized = new FixedLengthStream(bytes);
  // Together: a body of the wrong length fails the pipe and the put at once, and neither failure
  // is left unhandled.
  const [stored] = await Promise.all([
    ctx.packs.put(packKey(key), sized.readable, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
    }),
    source.pipeTo(sized.writable),
  ]);
  if (stored === null)
    throw new HttpError({
      status: 409,
      type: "exists",
      message: `${key} is already stored`,
    });
  const at = indexKey(key);
  if (
    trailing !== undefined &&
    (passed.over ||
      passed.had !== trailing.length ||
      !(await wholeIndex(trailing)))
  )
    throw bad("Not a version 2 pack index after the pack, or not whole");
  const idx = split?.first ?? trailing;
  if (idx !== undefined && at !== undefined) {
    // Another pack's index would fail every read of this one (main.rs fetch_stored checks the
    // pair): refused, and the pack, stored, is the caller's to collect as a failed try's.
    const named = idx.subarray(idx.length - 40, idx.length - 20);
    if (!sameBytes(named, trailer))
      throw bad("The index names another pack's checksum");
    await ctx.packs.put(packKey(at), idx);
  }
  return Response.json({ key, bytes: stored.size });
}

/** Whether `idx` is a version 2 pack index whose own trailing SHA-1 is of the bytes before it. */
async function wholeIndex(idx: Uint8Array): Promise<boolean> {
  const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
  if (view.getUint32(0) !== 0xff744f63 || view.getUint32(4) !== 2) return false;
  const own = new Uint8Array(
    await crypto.subtle.digest("SHA-1", idx.subarray(0, idx.length - 20)),
  );
  return sameBytes(own, idx.subarray(idx.length - 20));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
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

/**
 * POST /packs/list: one page of the repository's stored packs, of its code search segments
 * (`area: "search"`, keys whole), or of its flights' parts (`area: "flights"`, keys whole), for the
 * orphan sweep and the purge. A pack's index is listed as its
 * pack: left out when the page has the pack, else under the pack's key, so one left without its pack
 * is collected as an orphan pack is.
 */
async function list(
  packs: R2Bucket,
  v: Verified,
  cursor: unknown,
  area: unknown,
): Promise<ListPage> {
  const prefix = writePrefix(v);
  if (cursor !== null && typeof cursor !== "string")
    throw bad("cursor isn't a string or null");
  if (area !== undefined && area !== "search" && area !== "flights")
    throw bad('area is "search", "flights" or absent');
  const strip = area === undefined ? STORED : "";
  const root =
    area === undefined ? `${STORED}${prefix}/` : `${area}/${prefix}/`;
  const page = await packs.list({
    prefix: root,
    limit: LIST_PAGE,
    ...(cursor === null ? {} : { cursor }),
  });
  const keys = new Set(page.objects.map((o) => o.key));
  const listed = page.objects.flatMap((o) => {
    const pack = packOfIndex(o.key);
    if (pack === undefined) return [{ o, key: o.key }];
    return keys.has(pack) ? [] : [{ o, key: pack }];
  });
  return {
    objects: listed.map(({ o, key }) => ({
      key: key.slice(strip.length),
      uploaded: o.uploaded.getTime(),
      size: o.size,
    })),
    cursor: page.truncated ? page.cursor : null,
  };
}
