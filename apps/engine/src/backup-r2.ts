// The backup bucket's R2 binding as BackupEgress uses it (backup-egress.ts BackupBucket): apart from
// backup-egress.ts, which Node's tests import too, since this one needs the Workers runtime
// (FixedLengthStream, crypto.DigestStream). test/backup-workerd.test.ts runs it in workerd against
// Miniflare's R2.
import type { R2Bucket } from "@cloudflare/workers-types";
import type { BackupBucket } from "./backup-egress.ts";

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** `body` at its stated length, hashed as it goes by: the stream to hand on, and its sha256 once it's read. */
function hashed(
  body: ReadableStream<Uint8Array>,
  size: number,
): { stream: ReadableStream<Uint8Array>; sha256: Promise<string> } {
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  const fixed = new FixedLengthStream(size);
  void body
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, c) {
          await writer.write(chunk);
          c.enqueue(chunk);
        },
        async flush() {
          await writer.close();
        },
      }),
    )
    .pipeTo(fixed.writable)
    .catch(async (e: unknown) => {
      await writer.abort(e).catch(() => undefined);
    });
  return { stream: fixed.readable, sha256: digest.digest.then(hex) };
}

/** The backup bucket's binding as the egress uses it: at most two R2 calls each, a body streamed at its stated length. */
export function backupBucket(r2: R2Bucket): BackupBucket {
  const sized = (
    body: ReadableStream<Uint8Array>,
    size: number,
  ): ReadableStream<Uint8Array> => {
    const fixed = new FixedLengthStream(size);
    void body.pipeTo(fixed.writable).catch(() => undefined);
    return fixed.readable;
  };
  return {
    head: async (key) => {
      const o = await r2.head(key);
      if (o === null) return null;
      const sha = o.checksums.sha256;
      return { size: o.size, sha256: sha === undefined ? null : hex(sha) };
    },
    get: async (key, range) => {
      const o = await r2.get(
        key,
        range === undefined
          ? undefined
          : { range: { offset: range.offset, length: range.length } },
      );
      return o === null ? null : { body: o.body, size: o.size };
    },
    digest: async (key) => {
      const o = await r2.get(key);
      if (o === null) return null;
      const digest = new crypto.DigestStream("SHA-256");
      await o.body.pipeTo(digest);
      return { size: o.size, sha256: hex(await digest.digest) };
    },
    put: async (key, body, size, sha256) => {
      await r2.put(key, sized(body, size), { sha256 });
    },
    begin: async (key) => (await r2.createMultipartUpload(key)).uploadId,
    part: async (key, uploadId, partNumber, body, size) => {
      const h = hashed(body, size);
      // If the part fails, its digest is abandoned: its rejection is expected, not unhandled (rev-eng).
      h.sha256.catch(() => undefined);
      const p = await r2
        .resumeMultipartUpload(key, uploadId)
        .uploadPart(partNumber, h.stream);
      return { partNumber: p.partNumber, etag: p.etag, sha256: await h.sha256 };
    },
    complete: async (key, uploadId, parts) => {
      await r2.resumeMultipartUpload(key, uploadId).complete([...parts]);
    },
    abort: (key, uploadId) => r2.resumeMultipartUpload(key, uploadId).abort(),
  };
}
