// The backup bucket's R2 binding as BackupEgress uses it (backup-egress.ts BackupBucket): apart from
// backup-egress.ts, which Node's tests import too, since this one needs the Workers runtime
// (FixedLengthStream). test/backup-workerd.test.ts runs it in workerd against Miniflare's R2.
import type { R2Bucket } from "@cloudflare/workers-types";
import type { BackupBucket } from "./backup-egress.ts";

/** The backup bucket's binding as the egress uses it: one R2 call each, a body streamed at its stated length. */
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
    head: async (key) => (await r2.head(key))?.size ?? null,
    get: async (key, range) => {
      const o = await r2.get(
        key,
        range === undefined
          ? undefined
          : { range: { offset: range.offset, length: range.length } },
      );
      return o === null ? null : { body: o.body, size: o.size };
    },
    put: async (key, body, size) => {
      await r2.put(key, sized(body, size));
    },
    begin: async (key) => (await r2.createMultipartUpload(key)).uploadId,
    part: async (key, uploadId, partNumber, body, size) => {
      const p = await r2
        .resumeMultipartUpload(key, uploadId)
        .uploadPart(partNumber, sized(body, size));
      return { partNumber: p.partNumber, etag: p.etag };
    },
    complete: async (key, uploadId, parts) => {
      await r2.resumeMultipartUpload(key, uploadId).complete([...parts]);
    },
    abort: (key, uploadId) => r2.resumeMultipartUpload(key, uploadId).abort(),
  };
}
