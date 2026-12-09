// Packs in R2: one object per pack, `packs/<key>`. The engine writes them through the
// gateway's /internal/packs routes: a single put when the pack fits in one request (PART), or a
// multipart upload, one part of at most PART bytes per request, with the engine driving the
// loop. Every read here is one R2 get, whatever the pack's size (charter: bounded subrequests).
import type { Env } from "./env";

/** Most packs a streamed clone reads (one R2 get each); the engine repacks to stay under. */
export const MAX_STREAM_PACKS = 8;

/** Most bytes one Worker request carries to R2: a single put, or one multipart part. */
export const PART = 64 << 20;

export const packKey = (key: string) => `packs/${key}`;

/** Pack keys are `<repo>/<id>.pack`. */
export const validPackKey = (key: string) => /^[^/]+\/[A-Za-z0-9-]+\.pack$/.test(key);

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

/** Delete packs in one batched call (R2 takes up to 1000 keys). */
export async function deletePacks(env: Env, keys: string[]): Promise<void> {
  if (keys.length) await env.PACKS.delete(keys.map(packKey));
}
