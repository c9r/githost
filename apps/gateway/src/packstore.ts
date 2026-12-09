// Packs in R2, stored as fixed-size segments: `packs/<key>/<n>` (n = 0, 1, ...), each a
// single put of SEGMENT bytes (the last may be shorter). The engine writes them, after it has
// indexed and checked a pushed pack, through PUT /internal/packs/<key>/<n>. Segments avoid
// multipart uploads and let readers fetch any byte range of a pack.
import type { Env } from "./env";

export const SEGMENT = 16 << 20;

export const segKey = (key: string, n: number) => `packs/${key}/${n}`;

/** Segment sizes of a stored pack, in order. */
async function segments(env: Env, key: string): Promise<number[]> {
  const sizes: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.PACKS.list({ prefix: `packs/${key}/`, cursor });
    for (const o of page.objects) sizes[Number(o.key.slice(o.key.lastIndexOf("/") + 1))] = o.size;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return sizes;
}

export async function packSize(env: Env, key: string): Promise<number | null> {
  const s = await segments(env, key);
  return s.length ? s.reduce((a, b) => a + b, 0) : null;
}

/** Largest chunk readPack emits. */
const SLICE = 1 << 20;

/**
 * Stream bytes [offset, offset + length) of a stored pack (segments all SEGMENT long but the last).
 * Each segment range is read whole and emitted in 1 MiB slices: R2 body streams arrive in 4 KiB
 * chunks, and passing those through a JS stream one by one costs far more than the bytes.
 */
export function readPack(env: Env, key: string, offset: number, length: number): ReadableStream<Uint8Array> {
  let pos = offset;
  const end = offset + length;
  let buf: Uint8Array | null = null;
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!buf || at >= buf.length) {
          if (pos >= end) return controller.close();
          const n = Math.floor(pos / SEGMENT);
          const within = pos - n * SEGMENT;
          const len = Math.min(SEGMENT - within, end - pos);
          const range = within === 0 && len === SEGMENT ? undefined : { offset: within, length: len };
          const obj = await env.PACKS.get(segKey(key, n), range ? { range } : undefined);
          if (!obj) return controller.error(new Error(`missing pack segment ${key}/${n}`));
          buf = new Uint8Array(await obj.arrayBuffer());
          if (buf.length !== len) return controller.error(new Error(`short pack segment ${key}/${n}`));
          at = 0;
          pos += len;
        }
        const slice = buf.subarray(at, at + SLICE);
        at += slice.length;
        controller.enqueue(slice);
      },
    },
    { highWaterMark: 0 },
  );
}

export async function deletePack(env: Env, key: string): Promise<void> {
  const s = await segments(env, key);
  if (s.length) await env.PACKS.delete(s.map((_, n) => segKey(key, n)));
}
