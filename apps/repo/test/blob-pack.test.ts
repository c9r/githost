// A file as a pack of one blob, made while it streams (blob-pack.ts): its length is known before its
// first byte, the blob's id is git's, the zlib gives back the file, and the index names the blob, its
// offset and the pack's checksum, with its own checksum whole. Sizes cross the stored blocks' edges.
// Checked against git itself (verify-pack, cat-file, hash-object) from 0 bytes to 25 MiB when written.
import { describe, expect, it } from "vitest";
import {
  INDEX_BYTES,
  blobPack,
  blobPackBytes,
} from "../src/commits/blob-pack.ts";

const sha1 = async (b: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-1", b));
const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function packOf(file: Uint8Array, chunk: number, size = file.length) {
  const { stream, done } = blobPack(size);
  const w = stream.writable.getWriter();
  const parts: Uint8Array[] = [];
  const reading = (async () => {
    const r = stream.readable.getReader();
    for (;;) {
      const { done: end, value } = await r.read();
      if (end) return;
      parts.push(value);
    }
  })();
  const writing = (async () => {
    for (let i = 0; i < file.length; i += chunk)
      await w.write(file.slice(i, i + chunk));
    await w.close();
  })();
  await Promise.all([reading, writing]);
  const pack = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    pack.set(p, at);
    at += p.length;
  }
  return { pack, got: await done };
}

async function inflate(z: Uint8Array): Promise<Uint8Array> {
  const out = new Response(
    new Blob([z]).stream().pipeThrough(new DecompressionStream("deflate")),
  );
  return new Uint8Array(await out.arrayBuffer());
}

describe("blobPack", () => {
  for (const size of [0, 1, 15, 16, 65_535, 65_536, 200_003]) {
    it(`makes ${String(size)} bytes a pack git reads`, async () => {
      const file = new Uint8Array(size);
      for (let i = 0; i < size; i += 65_536)
        crypto.getRandomValues(file.subarray(i, i + 65_536));
      const { pack, got } = await packOf(file, 7_001);
      expect(pack.length).toBe(blobPackBytes(size));
      const head = new TextEncoder().encode(`blob ${String(size)}\0`);
      const named = new Uint8Array(head.length + size);
      named.set(head);
      named.set(file, head.length);
      expect(got.oid).toBe(hex(await sha1(named)));
      expect(got.checksum).toBe(
        hex(await sha1(pack.subarray(0, pack.length - 20))),
      );
      expect(hex(pack.subarray(pack.length - 20))).toBe(got.checksum);
      // The entry's header is 1 to 5 bytes; the zlib runs from after it to the checksum.
      let z = 12;
      while ((pack[z]! & 0x80) !== 0) z++;
      expect(await inflate(pack.subarray(z + 1, pack.length - 20))).toEqual(
        file,
      );
      const idx = got.index;
      expect(idx.length).toBe(INDEX_BYTES);
      const v = new DataView(idx.buffer);
      expect(v.getUint32(0)).toBe(0xff744f63);
      expect(v.getUint32(8 + 255 * 4)).toBe(1);
      expect(hex(idx.subarray(1032, 1052))).toBe(got.oid);
      expect(v.getUint32(1056)).toBe(12);
      expect(hex(idx.subarray(1060, 1080))).toBe(got.checksum);
      expect(hex(idx.subarray(1080))).toBe(
        hex(await sha1(idx.subarray(0, 1080))),
      );
    });
  }

  it("refuses a file that isn't the size it said", async () => {
    await expect(packOf(new Uint8Array(10), 4, 9)).rejects.toThrow();
    await expect(packOf(new Uint8Array(10), 4, 11)).rejects.toThrow();
  });
});
