// One file as a pack of one blob, made while its bytes stream past (githost/githost#286): so an upload
// of any size is stored without anything holding it whole. The pack's length follows from the file's
// before the first byte, so R2 takes it as one fixed-length put: the blob is undeltified and its zlib
// is "stored" blocks, which compress nothing. A repack (a Container's) compresses and deltifies it later,
// as it does every pack. The blob's id, the object's CRC and the pack's checksum are taken on the way,
// and the pack's version 2 index is made from them once the last byte has passed.
//
// Its CPU is two SHA-1s (crypto.DigestStream, native) and a CRC-32 and an Adler-32 in JS, per byte.

import type {
  TransformStream as Transform,
  TransformStreamDefaultController,
} from "@cloudflare/workers-types";

/** zlib's stored blocks hold at most this many bytes each. */
const BLOCK = 65_535;

/** A one-object pack's version 2 index, in bytes: header, fan-out, id, CRC, offset, two checksums. */
export const INDEX_BYTES = 8 + 256 * 4 + 20 + 4 + 4 + 20 + 20;

/** Where the object starts in its pack: after the 12-byte header. */
const OBJECT_AT = 12;

/** The blob's type in a pack entry's header. */
const OBJ_BLOB = 3;

/** A pack entry's header: its type and size, the size in 4 bits, then 7 at a time. */
function entryHeader(size: number): Uint8Array {
  const out: number[] = [];
  let first = (OBJ_BLOB << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  if (rest > 0) first |= 0x80;
  out.push(first);
  while (rest > 0) {
    let b = rest & 0x7f;
    rest = Math.floor(rest / 128);
    if (rest > 0) b |= 0x80;
    out.push(b);
  }
  return new Uint8Array(out);
}

const blocksOf = (size: number): number => Math.max(1, Math.ceil(size / BLOCK));

/** How long the pack of a `size`-byte file is: header, entry header, zlib, checksum. */
export function blobPackBytes(size: number): number {
  return (
    OBJECT_AT +
    entryHeader(size).length +
    2 +
    5 * blocksOf(size) +
    size +
    4 +
    20
  );
}

/** What the pack holds, known once its last byte has passed. */
export interface BlobPack {
  /** The blob's id, hex. */
  oid: string;
  /** The pack's checksum, hex: its last 20 bytes. */
  checksum: string;
  /** Its version 2 index, INDEX_BYTES long. */
  index: Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++)
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(crc: number, bytes: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** Adler-32 as zlib keeps it: `a` and `b` reduced at most every 5,552 bytes, which can't overflow. */
function adler32(state: { a: number; b: number }, bytes: Uint8Array): void {
  let { a, b } = state;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  state.a = a;
  state.b = b;
}

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
};

/** A stored block's header: final or not, then its length and the length's complement (LE). */
function blockHeader(len: number, final: boolean): Uint8Array {
  return new Uint8Array([
    final ? 1 : 0,
    len & 0xff,
    len >>> 8,
    ~len & 0xff,
    (~len >>> 8) & 0xff,
  ]);
}

/**
 * A transform from a `size`-byte file to its pack, blobPackBytes(size) long, and what the pack holds
 * once it has passed. A file shorter or longer than `size` errors the stream, so no put completes;
 * `done` rejects then too.
 */
export function blobPack(size: number): {
  stream: Transform<Uint8Array, Uint8Array>;
  done: Promise<BlobPack>;
} {
  if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff)
    throw new RangeError("A blob's size is 0 to 4 GiB");
  const blobHash = new crypto.DigestStream("SHA-1");
  const packHash = new crypto.DigestStream("SHA-1");
  const blobW = blobHash.getWriter();
  const packW = packHash.getWriter();
  let crc = 0;
  const adler = { a: 1, b: 0 };
  let left = size;
  let blocksLeft = blocksOf(size);
  let inBlock = 0;
  let resolve!: (p: BlobPack) => void;
  let reject!: (e: unknown) => void;
  const done = new Promise<BlobPack>((y, n) => {
    resolve = y;
    reject = n;
  });
  done.catch(() => {});

  const out = async (
    c: TransformStreamDefaultController<Uint8Array>,
    b: Uint8Array,
    entry: boolean,
  ) => {
    await packW.write(b);
    if (entry) crc = crc32(crc, b);
    c.enqueue(b);
  };
  const nextBlock = async (c: TransformStreamDefaultController<Uint8Array>) => {
    inBlock = Math.min(BLOCK, left);
    blocksLeft--;
    await out(c, blockHeader(inBlock, blocksLeft === 0), true);
  };
  const fail = (
    c: TransformStreamDefaultController<Uint8Array>,
    message: string,
  ): void => {
    const e = new Error(message);
    reject(e);
    c.error(e);
  };

  const stream = new TransformStream<Uint8Array, Uint8Array>({
    async start(c) {
      const head = new Uint8Array(OBJECT_AT);
      head.set([0x50, 0x41, 0x43, 0x4b]);
      new DataView(head.buffer).setUint32(4, 2);
      new DataView(head.buffer).setUint32(8, 1);
      await out(c, head, false);
      await out(c, entryHeader(size), true);
      await out(c, new Uint8Array([0x78, 0x01]), true);
      await blobW.write(new TextEncoder().encode(`blob ${String(size)}\0`));
      await nextBlock(c);
    },
    async transform(chunk, c) {
      if (chunk.byteLength > left)
        return fail(c, `The file is longer than its ${String(size)} bytes`);
      let at = 0;
      while (at < chunk.byteLength) {
        if (inBlock === 0) await nextBlock(c);
        const piece = chunk.subarray(at, at + inBlock);
        await blobW.write(piece);
        adler32(adler, piece);
        at += piece.byteLength;
        inBlock -= piece.byteLength;
        left -= piece.byteLength;
        await out(c, piece, true);
      }
    },
    async flush(c) {
      if (left !== 0)
        return fail(c, `The file is shorter than its ${String(size)} bytes`);
      await out(c, u32(((adler.b << 16) | adler.a) >>> 0), true);
      await packW.close();
      await blobW.close();
      const sum = new Uint8Array(await packHash.digest);
      const oid = new Uint8Array(await blobHash.digest);
      c.enqueue(sum);
      const index = new Uint8Array(INDEX_BYTES);
      const v = new DataView(index.buffer);
      v.setUint32(0, 0xff744f63);
      v.setUint32(4, 2);
      for (let i = oid[0]!; i < 256; i++) v.setUint32(8 + i * 4, 1);
      let at = 8 + 1024;
      index.set(oid, at);
      v.setUint32((at += 20), crc);
      v.setUint32((at += 4), OBJECT_AT);
      index.set(sum, (at += 4));
      at += 20;
      index.set(
        new Uint8Array(
          await crypto.subtle.digest("SHA-1", index.subarray(0, at)),
        ),
        at,
      );
      resolve({ oid: hex(oid), checksum: hex(sum), index });
    },
  });
  return { stream, done };
}
