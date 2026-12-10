// Packs in R2: one object per pack, `packs/<key>`. The engine writes them through the
// gateway's /internal/packs routes: a single put when the pack fits in one request (PART), or a
// multipart upload, one part of at most PART bytes per request, with the engine driving the
// loop. Every read here is one R2 get, whatever the pack's size (charter: bounded subrequests).
import type { Env } from "./env";

/** Most packs a streamed clone reads (one R2 get each); the engine repacks to stay under. */
export const MAX_STREAM_PACKS = 8;

/** Most bytes one Worker request carries to R2: a single put, or one multipart part. */
export const PART = 64 << 20;

/**
 * The R2 key of a pack. Temporary fetch packs (`<repo>/fetch-<id>.pack`, written by the engine
 * for one response) live under `tmp/`, where an R2 lifecycle rule expires any a failed
 * response left behind (docs/DEPLOY.md).
 */
export const packKey = (key: string) => (/\/(fetch|archive)-[^/]*$/.test(key) ? `tmp/${key}` : `packs/${key}`);

/**
 * Pack keys are `<repo>/<id>.pack`. Archives the engine builds (src/code/archive.ts) share the
 * same door: `<repo>/archive-<tree>-<prefix hash>.(tar.gz|zip)`, kept under `tmp/` too.
 */
export const validPackKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.pack$/.test(key) || /^[^/]+\/archive-[0-9a-f]{40}-[0-9a-f]{16}\.(tar\.gz|zip)$/.test(key);

/** Chunk size readPack emits. */
const SLICE = 1 << 20;

/**
 * Stream bytes [offset, offset + length) of a stored pack with one ranged get. The body is read
 * through a BYOB reader in 1 MiB `readAtLeast` steps: R2 bodies arrive in small chunks, and
 * handing those through a JS stream one at a time costs far more than the bytes.
 */
export function readPack(env: Env, key: string, offset: number, length: number): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader | null = null;
  let left = length;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (left <= 0) return c.close();
        if (!reader) {
          const obj = await env.PACKS.get(packKey(key), { range: { offset, length } });
          if (!obj) return c.error(new Error(`missing pack ${key}`));
          reader = obj.body.getReader({ mode: "byob" });
        }
        const want = Math.min(SLICE, left);
        const { value, done } = await reader.readAtLeast(want, new Uint8Array(want));
        if (done || !value?.byteLength) return c.error(new Error(`short pack ${key}`));
        left -= value.byteLength;
        c.enqueue(value);
        if (left <= 0) c.close();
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
export function sliced(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader;
  try {
    reader = body.getReader({ mode: "byob" });
  } catch {
    return body;
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const { value, done } = await reader.readAtLeast(SLICE, new Uint8Array(SLICE));
        if (value?.byteLength) c.enqueue(value);
        if (done) c.close();
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Delete packs in one batched call (R2 takes up to 1000 keys). */
export async function deletePacks(env: Env, keys: string[]): Promise<void> {
  if (keys.length) await env.PACKS.delete(keys.map(packKey));
}

/**
 * Geometric repack plan: the index of the first pack to merge (every pack from there on is
 * merged into one), or null if none is due. A repack is due when there are more than
 * MAX_STREAM_PACKS packs, or a pack overlaps earlier ones (duplicates > 0). The merged suffix
 * is the smallest that leaves at most MAX_STREAM_PACKS - 1 packs, takes in every overlapping
 * pack, and leaves each kept pack at least twice the size of everything after it, so big old
 * packs are rarely rewritten (as `git repack --geometric=2`).
 */
export function repackPlan(packs: { bytes: number; duplicates: number }[], max = MAX_STREAM_PACKS): number | null {
  const n = packs.length;
  const firstDup = packs.findIndex((p) => p.duplicates > 0);
  if (n <= max && firstDup < 0) return null;
  let from = Math.min(n - 1, max - 1, firstDup < 0 ? n : firstDup);
  let tail = packs.slice(from).reduce((a, p) => a + p.bytes, 0);
  while (from > 0 && packs[from - 1].bytes < 2 * tail) {
    from--;
    tail += packs[from].bytes;
  }
  // Merging one pack only helps if it overlaps earlier packs.
  if (n - from < 2 && packs[from].duplicates === 0) return null;
  return from;
}
