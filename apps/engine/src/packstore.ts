// Packs in R2 (apps/gateway/src/packstore.ts, copied): one object per pack, `packs/<key>`, and the
// engine's temporary fetch packs and archives under `tmp/`. The engine Worker is their only writer:
// the Container writes through EngineEgress, a single put when the pack fits in one request (PART),
// or a multipart upload, one part per request, with the Container driving the loop. Every read here
// is one R2 get, whatever the pack's size.
import type { R2Bucket } from "@cloudflare/workers-types";

/** Most bytes one Worker request carries to R2: a single put, or one multipart part. */
export const PART = 64 << 20;

/**
 * The R2 key of a pack: `packs/<key>`. An archive the engine builds lives under `tmp/`, a cache
 * an R2 lifecycle rule expires (docs/selfhost/deploy.md).
 */
export const packKey = (key: string) =>
  /\/archive-[^/]*$/.test(key) ? `tmp/${key}` : `packs/${key}`;

/**
 * Pack keys are `<repo>/<id>.pack`. Archives the engine builds (crates/engine/src/code.rs) share
 * the same door: `<repo>/archive-<tree>-<prefix hash>.(tar.gz|zip)`. A fetch's pack is never
 * stored: the engine streams it as it writes it, so `<repo>/fetch-….pack` is refused, and no
 * fetch can leave one behind.
 */
export const validPackKey = (key: string) =>
  (/^[^/]+\/[A-Za-z0-9-]+\.pack$/.test(key) && !/\/fetch-/.test(key)) ||
  /^[^/]+\/archive-[0-9a-f]{40}-[0-9a-f]{16}\.(tar\.gz|zip)$/.test(key);

/**
 * A pack's index, `<repo>/<id>.idx`, stored beside its pack by the Container: what a receive reads
 * of a pack its cache lacks (crates/engine/src/ranged.rs). It's the engine's alone: it goes with its
 * pack (indexKey), and a listing names it by its pack (packOfIndex), so repo never sees one.
 */
export const validIndexKey = (key: string): boolean =>
  /^[^/]+\/[A-Za-z0-9-]+\.idx$/.test(key);

/** The index key of the pack under `key`; undefined for what has none (an archive, roots). */
export const indexKey = (key: string): string | undefined =>
  key.endsWith(".pack") ? `${key.slice(0, -".pack".length)}.idx` : undefined;

/** The pack key an index belongs to; undefined when `key` isn't an index's. */
export const packOfIndex = (key: string): string | undefined =>
  key.endsWith(".idx") ? `${key.slice(0, -".idx".length)}.pack` : undefined;

/**
 * A reclaim job's roots (engine.ts Job): `<repo>/<id>.roots`, stored beside the packs (`packs/<key>`)
 * so the purge's listing and collect's delete cover it. Its bytes are object ids, each 40 hex
 * digits and a newline (ROOT_LINE bytes).
 */
export const validRootsKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.roots$/.test(key);

/**
 * A scan's reachable set (crates/engine/src/readable.rs): `<repo>/<id>.reach`, the sorted 20-byte
 * ids of everything the scan's roots reached, beside the packs for the same reason as roots. The
 * engine writes it through the egress once per scan, and reads it to check a read by id.
 */
export const validReachKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.reach$/.test(key);

/** One root in a roots object: 40 hex digits and "\n". */
export const ROOT_LINE = 41;

/** Chunk size readPack emits. */
const SLICE = 1 << 20;

/** A pack's entries, without its 12-byte header or 20-byte trailer, with one ranged get. */
export function readEntries(
  packs: R2Bucket,
  key: string,
): ReadableStream<Uint8Array> {
  return readStored(packs, key, 12, (size) => size - 32);
}

/**
 * A pack stored in parts (a cover written as a flight, program cover-flight.md): `<prefix>/<n>` for
 * n below `parts`, `total` bytes together. Its entries, the bytes between its 12-byte header and its
 * 20-byte trailer, part after part: one get each. A part shorter than the bytes still owed ends
 * where it ends, and the next is read; a pack whose parts hold less than `total` is an error.
 */
export function readPartedEntries(
  packs: R2Bucket,
  prefix: string,
  parts: number,
  total: number,
): ReadableStream<Uint8Array> {
  const end = total - 20;
  let at = 12;
  let n = 0;
  let cur: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        for (;;) {
          if (at >= end) {
            await cur?.cancel();
            return c.close();
          }
          if (cur === undefined) {
            if (n >= parts)
              return c.error(
                new Error(
                  `short pack ${prefix}: ${String(at)} of ${String(total)} bytes`,
                ),
              );
            const key = `${prefix}/${String(n)}`;
            // Part 0 starts with the header; every part is read only as far as the entries go.
            const from = n === 0 ? 12 : 0;
            const owed = end - at;
            cur = readStored(packs, key, from, (size) =>
              Math.min(size - from, owed),
            ).getReader();
            n++;
          }
          const { done, value } = await cur.read();
          if (done) {
            cur = undefined;
            continue;
          }
          at += value.byteLength;
          c.enqueue(value);
          return;
        }
      },
      async cancel(reason) {
        await cur?.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** A whole stored object, with one get. */
export function readWhole(
  packs: R2Bucket,
  key: string,
): ReadableStream<Uint8Array> {
  return readStored(packs, key, 0, (size) => size);
}

/**
 * Bytes from `offset` of a stored object, as many as `length` says given its size, with one get
 * from `offset` to the object's end, of which the bytes past `length` are never read. The body is
 * read through a BYOB reader in 1 MiB `readAtLeast` steps: R2 bodies arrive in small chunks, and
 * handing those through a JS stream one at a time costs far more than the bytes.
 */
function readStored(
  packs: R2Bucket,
  key: string,
  offset: number,
  length: (size: number) => number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader | undefined;
  let left = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (reader === undefined) {
          const obj = await packs.get(packKey(key), { range: { offset } });
          if (obj === null) return c.error(new Error(`missing pack ${key}`));
          left = length(obj.size);
          if (left < 0) return c.error(new Error(`short pack ${key}`));
          reader = obj.body.getReader({ mode: "byob" });
        }
        if (left <= 0) {
          await reader.cancel();
          return c.close();
        }
        const want = Math.min(SLICE, left);
        const { value, done } = await reader.readAtLeast(
          want,
          new Uint8Array(want),
        );
        if (done || value.byteLength === 0)
          return c.error(new Error(`short pack ${key}`));
        left -= value.byteLength;
        c.enqueue(value);
        if (left <= 0) {
          await reader.cancel();
          c.close();
        }
      },
      async cancel() {
        await reader?.cancel();
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * `body` re-chunked into 1 MiB slices, read with a BYOB reader's `readAtLeast`, which fills
 * each slice natively. Byte streams that arrive in small pieces (R2 bodies; a push from git,
 * sent chunked in pieces of ~8 KB) otherwise cross every later hop one piece at a time, and
 * each hop pays per piece: under CPU contention that, not the bytes, set the time. A stream
 * that isn't a byte stream (a decompressed body) passes through as it is.
 */
export function sliced(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader;
  try {
    reader = body.getReader({ mode: "byob" });
  } catch {
    return body;
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const { value, done } = await reader.readAtLeast(
          SLICE,
          new Uint8Array(SLICE),
        );
        if (value !== undefined && value.byteLength > 0) c.enqueue(value);
        if (done) c.close();
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
