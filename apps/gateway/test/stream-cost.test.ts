// A streamed fetch (git.ts streamPacks) is one Worker request, and the runtime cuts a request off
// at its CPU limit: past it, git reads a pack that stops ("early EOF"). Its CPU grows with the
// bytes it carries, so what bounds it is the work per byte and the most bytes it may carry. These
// count the work rather than time it (a timer here measures this machine's load): one framed copy
// per slice, hashed natively, never in wasm (crates/wire's hasher is no longer bound in wire.ts);
// and the byte cap, times the measured cost, fits the limit cloudflare.config.ts sets.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { WORKER_CPU_MS } from "../resources";
import { streamPacks } from "../src/git";
import {
  MAX_STREAM_BYTES,
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  STREAM_CPU_MARGIN,
  STREAM_CPU_MS_PER_GIB,
} from "../src/packstore";
import type { PackRow } from "../src/repo";

const MiB = 2 ** 20;
const GiB = 2 ** 30;

/** A stored pack's bytes: a header, `body` as its entries, and a 20-byte trailer. */
function storedPack(body: Uint8Array): Uint8Array {
  const p = new Uint8Array(12 + body.length + 20);
  p.set(body, 12);
  return p;
}

/** `n` bytes that differ from slice to slice, so a misplaced slice changes the hash. */
function bytes(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 2654435761 + seed) >>> 24;
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Band 1's bytes from side-band packets (and nothing else may be on the wire). */
function band1(wire: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let o = 0;
  while (o < wire.length) {
    const len = parseInt(new TextDecoder().decode(wire.subarray(o, o + 4)), 16);
    if (len === 0) {
      o += 4;
      continue;
    }
    expect(wire[o + 4]).toBe(1);
    parts.push(wire.subarray(o + 5, o + len));
    o += len;
  }
  return concat(parts);
}

async function put(key: string, body: Uint8Array): Promise<PackRow> {
  const p = storedPack(body);
  await env.packs.put(`packs/${key}`, p);
  return { key, objects: 3, bytes: p.length, duplicates: 0 };
}

async function drain(s: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const r = s.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

describe("a streamed fetch's CPU", () => {
  const bodies = [bytes(2 * MiB + 12_345, 1), bytes(300_000, 2)];
  const expected = async () => {
    const header = new Uint8Array([
      0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 6,
    ]);
    const entries = concat([header, ...bodies]);
    const trailer = new Uint8Array(
      await crypto.subtle.digest("SHA-1", entries),
    );
    return concat([entries, trailer]);
  };

  it("streams stored packs as one pack, its trailer hashed as the bytes pass", async () => {
    const packs = [
      await put("r/a.pack", bodies[0]!),
      await put("r/b.pack", bodies[1]!),
    ];
    const head = new TextEncoder().encode("000dpackfile\n");
    for (const max of [65515, 0]) {
      const wire = concat(await drain(streamPacks(env, packs, 6, max, head)));
      expect(new TextDecoder().decode(wire.subarray(0, head.length))).toBe(
        "000dpackfile\n",
      );
      const pack =
        max === 0
          ? wire.subarray(head.length)
          : band1(wire.subarray(head.length));
      expect(pack).toEqual(await expected());
      if (max > 0)
        expect(new TextDecoder().decode(wire.subarray(-4))).toBe("0000");
    }
  });

  it("sends each slice it reads as one framed chunk, and nothing more per byte", async () => {
    const packs = [
      await put("r/c.pack", bodies[0]!),
      await put("r/d.pack", bodies[1]!),
    ];
    const chunks = await drain(
      streamPacks(env, packs, 6, 65515, new Uint8Array(0)),
    );
    // readPack hands over 1 MiB slices: 3 for the first pack, 1 for the second.
    const slices =
      Math.ceil(bodies[0]!.length / MiB) + Math.ceil(bodies[1]!.length / MiB);
    // The protocol lines, the header, one chunk per slice, the trailer and the flush.
    expect(chunks.length).toBe(2 + slices + 2);
  });

  it("carries no more than fits the request's CPU limit, with a wide margin", () => {
    // Every pack a stream may read, each at the merge cap, fits the byte cap: at the defaults a
    // clone streams rather than going to the engine.
    expect(MAX_STREAM_PACKS * REPACK_MAX_BYTES).toBeLessThanOrEqual(
      MAX_STREAM_BYTES,
    );
    // And the byte cap's CPU, at the measured cost times the margin, fits the limit. Raising a
    // cap, or a slower path, has to raise the limit or lower the other.
    const worst =
      (MAX_STREAM_BYTES / GiB) * STREAM_CPU_MS_PER_GIB * STREAM_CPU_MARGIN;
    expect(worst).toBeLessThanOrEqual(WORKER_CPU_MS);
    // Not by chance: the default limit, 30 s, wouldn't carry it.
    expect(worst).toBeGreaterThan(30_000);
  });
});
