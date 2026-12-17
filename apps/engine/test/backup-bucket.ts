// A backup bucket in memory, as BackupEgress uses the engine's R2 binding (backup-egress.ts BackupBucket):
// for the egress's tests and for the upload's end to end (tests/backup/upload.test.ts). Like R2, a write
// in parts wants every part but the last the same size, and like githost-backups' bucket locks, what's
// under backups/ and packs/ can't be overwritten.
import type { BackupBucket, BucketPart } from "../src/backup-egress.ts";

export interface MemoryBucket extends BackupBucket {
  readonly objects: Map<string, Buffer>;
  /** Each call, as `<op> <key>`, in order. */
  readonly seen: string[];
  /** The bodies the bucket was handed, as they came: a test checks they're the request's own stream. */
  readonly bodies: ReadableStream<Uint8Array>[];
}

async function read(
  body: ReadableStream<Uint8Array>,
  size: number,
): Promise<Buffer> {
  const got = Buffer.from(await new Response(body).arrayBuffer());
  if (got.length !== size)
    throw new Error(`a body of ${got.length} bytes, stated ${size}`);
  return got;
}

export function memoryBucket(): MemoryBucket {
  const objects = new Map<string, Buffer>();
  const seen: string[] = [];
  const bodies: ReadableStream<Uint8Array>[] = [];
  const uploads = new Map<
    string,
    { key: string; parts: Map<number, Buffer> }
  >();
  let ids = 0;
  const write = (key: string, bytes: Buffer): void => {
    if (objects.has(key) && /\/(backups|packs)\//.test(key))
      throw new Error(`${key} is locked`);
    objects.set(key, bytes);
  };
  const upload = (key: string, uploadId: string) => {
    const u = uploads.get(uploadId);
    if (u === undefined || u.key !== key)
      throw new Error(`no write in parts ${uploadId} of ${key}`);
    return u;
  };
  return {
    objects,
    seen,
    bodies,
    head(key) {
      seen.push(`head ${key}`);
      return Promise.resolve(objects.get(key)?.length ?? null);
    },
    get(key, range) {
      seen.push(
        range === undefined
          ? `get ${key}`
          : `get ${key} ${String(range.offset)}+${String(range.length)}`,
      );
      const o = objects.get(key);
      // As R2: what there is of the range.
      const bytes =
        o === undefined || range === undefined
          ? o
          : o.subarray(range.offset, range.offset + range.length);
      return Promise.resolve(
        o === undefined || bytes === undefined
          ? null
          : { body: new Blob([bytes]).stream(), size: o.length },
      );
    },
    async put(key, body, size) {
      seen.push(`put ${key}`);
      bodies.push(body);
      write(key, await read(body, size));
    },
    begin(key) {
      seen.push(`begin ${key}`);
      const id = `u${String(++ids)}`;
      uploads.set(id, { key, parts: new Map() });
      return Promise.resolve(id);
    },
    async part(key, uploadId, partNumber, body, size) {
      seen.push(`part ${key} ${String(partNumber)}`);
      bodies.push(body);
      upload(key, uploadId).parts.set(partNumber, await read(body, size));
      return { partNumber, etag: `e${String(partNumber)}` };
    },
    complete(key, uploadId, parts: readonly BucketPart[]) {
      seen.push(`complete ${key}`);
      const u = upload(key, uploadId);
      const bytes = parts.map((p) => {
        const b = u.parts.get(p.partNumber);
        if (b === undefined || p.etag !== `e${String(p.partNumber)}`)
          throw new Error(`part ${String(p.partNumber)} wasn't written`);
        return b;
      });
      const first = bytes[0]?.length ?? 0;
      if (bytes.slice(0, -1).some((b) => b.length !== first))
        throw new Error("every part but the last is the same size");
      uploads.delete(uploadId);
      write(key, Buffer.concat(bytes));
      return Promise.resolve();
    },
    abort(key, uploadId) {
      seen.push(`abort ${key}`);
      upload(key, uploadId);
      uploads.delete(uploadId);
      return Promise.resolve();
    },
  };
}
