// A backup's copy in a bucket: `pnpm backup upload` puts a whole backup folder (backup.ts's
// backupAll) into an R2 or S3 bucket, and `pnpm backup download` brings one back out for
// restore-all. The layout, under each instance's host name (docs/selfhost/backup.md, "Keep a copy in
// a bucket"):
//
//   <host>/index.json                        the backups, newest first, each with the githost SHA
//                                            that wrote it; written last, so an entry is a whole copy
//   <host>/backups/<UTC stamp>-<sha12>/…     the tables, accounts, backup.json, files.json and
//                                            verify.json of one backup
//   <host>/packs/<week>/<owner>/<name>/<pack>.<sha256>
//                                            git packs, each stored once a week: a pack never
//                                            changes, so a week's backups share one copy
//
// A deploy reads only index.json to check that a recent verified backup exists.
//
// Nothing is taken as stored on its size. Every write states the sha256 of what's sent, and the bucket
// stores nothing that doesn't match it; a file is "already there" only when the stored copy's sha256
// is its own. A pack's key names its sha256, so a week's copy is that exact content: if a copy under it
// isn't (one stored damaged, which the bucket's lock keeps from being replaced), the pack goes under
// `<key>.2`, then `.3`, and files.json says where. files.json lists each file's sha256 too, and a
// download checks every file against it (2026-12-17: a pack stored at its full length with 4 KiB
// blocks out of place, kept by every later backup as "already there, same size").
//
// Packs are grouped by the week of the backup that sent them (the Monday, UTC), and each week's first
// backup sends every pack again. That keeps the age of any pack within a week of every backup that
// uses it, so retention can go by age alone, with no sweep that reads what each backup names: lock
// and keep backups/ for N days and packs/ for N + 7, and expire both after. A commit someone removed
// from githost (a pushed secret, say) then leaves the backups within N + 7 days, which nothing
// shorter could promise, since a backup is a copy of what githost held when it was taken.
import { createHash, createHmac } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  CONTENT_DIGEST,
  contentDigest,
  sha256OfDigest,
} from "../packages/lib/src/content-digest.ts";
import { projectDir, projectOfContents } from "./backup-projects.ts";

/** A stored object: its size, and its sha256 as hex if the bucket can say. */
export interface Stored {
  size: number;
  sha256: string | null;
  /** True when the sha256 came from reading the object back just now: it wants its marker written. */
  read?: boolean;
}

/** Where a copy is kept: what upload and download need of a bucket. */
export interface Target {
  /** The object, or null when there is none. */
  head(key: string): Promise<Stored | null>;
  /** Store `file`, whose sha256 (hex) is `sha256`: the bucket refuses it if what arrives differs. */
  put(key: string, file: string, sha256: string): Promise<void>;
  /**
   * Record that the object under `key`, read back, is `sha256`, so it isn't read back again (the
   * egress's MARKER_SUFFIX). Only a target that reads back what it can't keep a checksum of has it.
   */
  mark?(key: string, sha256: string): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  putJson(key: string, value: unknown): Promise<void>;
  /** Write the object to `file`; returns its size. */
  download(key: string, file: string, size?: number): Promise<number>;
}

/** One backup in a host's index.json. */
export interface IndexEntry {
  at: string;
  /** The githost commit the instance ran when the backup was taken: 12 to 40 hex, as its version tag gives it. */
  sha: string;
  /** Its folder in the bucket, under the host: `backups/<stamp>-<sha12>`. */
  dir: string;
  verified: boolean;
  repositories: number;
  failed: number;
}

/** Each file of a backup and where it lies in the bucket (files.json). */
interface FileList {
  sha: string;
  at: string;
  /** `sha256`: hex; absent in a list written before 2026-12-17. */
  files: { path: string; key: string; size: number; sha256?: string }[];
}

/** A file's sha256, as hex, read from disk. */
export async function sha256File(
  file: string,
  range?: { start: number; end: number },
): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file, range))
    h.update(chunk as Buffer);
  return h.digest("hex");
}

const sha256Bytes = (b: Buffer): string =>
  createHash("sha256").update(b).digest("hex");

/** An S3 API endpoint (R2's included), signed with signature version 4. */
export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** "auto" for R2. */
  region?: string;
}

/**
 * A bucket over the S3 API. The payload is sent unsigned so a pack streams from disk rather than
 * being held whole. A 5xx or a dropped connection is tried again, up to five times; every request
 * has a time limit of a minute plus a second for each 64 KiB it carries.
 */
export function s3Target(config: S3Config): Target {
  const region = config.region ?? "auto";
  const base = config.endpoint.replace(/\/$/, "");
  const hmac = (k: Buffer | string, s: string): Buffer =>
    createHmac("sha256", k).update(s).digest();
  const encodeKey = (k: string): string =>
    k
      .split("/")
      .map((s) =>
        encodeURIComponent(s).replace(
          /[!'()*]/g,
          (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
        ),
      )
      .join("/");

  async function send(
    method: "GET" | "HEAD" | "PUT",
    key: string,
    body?: {
      stream: () => Readable;
      size: number;
      type?: string;
      sha256: string;
    },
    bytes = body?.size ?? 0,
  ): Promise<Response> {
    const url = new URL(`${base}/${config.bucket}/${encodeKey(key)}`);
    for (let attempt = 1; ; attempt++) {
      const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
      const day = now.slice(0, 8);
      const headers: Record<string, string> = {
        host: url.host,
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
        "x-amz-date": now,
      };
      if (body !== undefined) {
        headers["content-length"] = String(body.size);
        if (body.type !== undefined) headers["content-type"] = body.type;
        // R2 (and S3) store it only if it matches, and keep it for a HEAD to answer.
        headers["x-amz-checksum-sha256"] = Buffer.from(
          body.sha256,
          "hex",
        ).toString("base64");
      } else if (method === "HEAD") headers["x-amz-checksum-mode"] = "ENABLED";
      const names = Object.keys(headers).sort();
      const canonical = [
        method,
        url.pathname,
        "",
        names.map((n) => `${n}:${headers[n]}\n`).join(""),
        names.join(";"),
        "UNSIGNED-PAYLOAD",
      ].join("\n");
      const scope = `${day}/${region}/s3/aws4_request`;
      const toSign = [
        "AWS4-HMAC-SHA256",
        now,
        scope,
        createHash("sha256").update(canonical).digest("hex"),
      ].join("\n");
      const key4 = hmac(
        hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), region), "s3"),
        "aws4_request",
      );
      const signature = createHmac("sha256", key4).update(toSign).digest("hex");
      const sent: Record<string, string> = {};
      for (const n of names) if (n !== "host") sent[n] = headers[n]!;
      sent.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
      try {
        const init: RequestInit & { duplex?: "half" } = {
          method,
          headers: sent,
          signal: AbortSignal.timeout(60_000 + Math.ceil(bytes / 65536) * 1000),
        };
        if (body !== undefined) {
          init.body = Readable.toWeb(
            body.stream(),
          ) as ReadableStream<Uint8Array>;
          init.duplex = "half";
        }
        const r = await fetch(url, init);
        if (r.status >= 500 && attempt < 5) {
          await r.arrayBuffer();
          throw new Error(`${method} ${key}: ${r.status}`);
        }
        return r;
      } catch (e) {
        if (attempt >= 5) throw e;
        await new Promise((d) => setTimeout(d, 250 * 2 ** attempt));
      }
    }
  }

  const refused = async (r: Response, what: string): Promise<never> => {
    throw new Error(`${what}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  };

  return {
    async head(key) {
      const r = await send("HEAD", key);
      if (r.status === 404) return null;
      if (r.status !== 200) return refused(r, `HEAD ${key}`);
      const sum = r.headers.get("x-amz-checksum-sha256");
      return {
        size: Number(r.headers.get("content-length")),
        sha256:
          sum === null ? null : Buffer.from(sum, "base64").toString("hex"),
      };
    },
    async put(key, file, sha256) {
      const size = statSync(file).size;
      const r = await send("PUT", key, {
        stream: () => createReadStream(file),
        size,
        sha256,
      });
      if (r.status !== 200) await refused(r, `PUT ${key}`);
      await r.arrayBuffer();
    },
    async getJson<T>(key: string): Promise<T | null> {
      const r = await send("GET", key);
      if (r.status === 404) {
        await r.arrayBuffer();
        return null;
      }
      if (r.status !== 200) return refused(r, `GET ${key}`);
      return (await r.json()) as T;
    },
    async putJson(key, value) {
      const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
      const r = await send("PUT", key, {
        stream: () => Readable.from([bytes]),
        size: bytes.length,
        type: "application/json",
        sha256: sha256Bytes(bytes),
      });
      if (r.status !== 200) await refused(r, `PUT ${key}`);
      await r.arrayBuffer();
    },
    async download(key, file, size) {
      // A body that drops partway is fetched again whole, not only a refused request.
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await send("GET", key, undefined, size ?? 0);
          if (r.status !== 200) return await refused(r, `GET ${key}`);
          mkdirSync(dirname(file), { recursive: true });
          await pipeline(
            Readable.fromWeb(r.body as WebReadableStream),
            createWriteStream(file),
          );
          const got = statSync(file).size;
          if (size !== undefined && got !== size)
            throw new Error(`GET ${key}: ${got} bytes, expected ${size}`);
          return got;
        } catch (e) {
          if (attempt >= 5) throw e;
          await new Promise((d) => setTimeout(d, 250 * 2 ** attempt));
        }
      }
    },
  };
}

/** A write the bucket took that doesn't hash to what was sent: stored changed, and locked so. */
export class StoredChanged extends Error {
  constructor(key: string, sent: string, stored: string | null) {
    super(
      `${key}: stored as sha256 ${stored ?? "(none)"}, not the ${sent} sent`,
    );
    this.name = "StoredChanged";
  }
}

/**
 * The most one write to a binding target carries: an object put whole, or each part of one put in
 * parts (every part but the last exactly this). BackupEgress's PART_BYTES (apps/engine/src/backup-egress.ts),
 * which refuses more: a Container's outbound handler takes a body of at most 100 MiB.
 */
export const PART_BYTES = 32 * 2 ** 20;

/**
 * The bucket through BackupEgress (apps/engine/src/backup-egress.ts), which holds the engine's binding to
 * it: `base` is http://githost.internal/bucket, and the backup Container carries no credential for the
 * bucket at all. A file larger than PART_BYTES goes in parts, one request each, so no request carries
 * more. A 5xx or a dropped connection is tried again, up to five times, as s3Target's are.
 */
export function bindingTarget(base: string): Target {
  const root = base.replace(/\/$/, "");
  const encodeKey = (k: string): string =>
    k.split("/").map(encodeURIComponent).join("/");

  async function send(
    method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
    key: string,
    query: string,
    body?: {
      stream: () => Readable;
      size: number;
      type?: string;
      sha256?: string;
    },
    bytes = body?.size ?? 0,
    range?: string,
  ): Promise<Response> {
    const url = `${root}/${encodeKey(key)}${query}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const init: RequestInit & { duplex?: "half" } = {
          method,
          signal: AbortSignal.timeout(60_000 + Math.ceil(bytes / 65536) * 1000),
        };
        if (range !== undefined) init.headers = { range };
        if (body !== undefined) {
          const headers: Record<string, string> = {
            "content-length": String(body.size),
          };
          if (body.type !== undefined) headers["content-type"] = body.type;
          // The body's Content-Digest: the egress stores nothing that doesn't match it.
          if (body.sha256 !== undefined)
            headers[CONTENT_DIGEST] = contentDigest(body.sha256);
          init.headers = headers;
          init.body = Readable.toWeb(
            body.stream(),
          ) as ReadableStream<Uint8Array>;
          init.duplex = "half";
        }
        const r = await fetch(url, init);
        if (r.status >= 500 && attempt < 5) {
          await r.arrayBuffer();
          throw new Error(`${method} ${key}: ${r.status}`);
        }
        return r;
      } catch (e) {
        if (attempt >= 5) throw e;
        await new Promise((d) => setTimeout(d, 250 * 2 ** attempt));
      }
    }
  }

  const refused = async (r: Response, what: string): Promise<never> => {
    throw new Error(`${what}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  };
  const json = (value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return {
      stream: () => Readable.from([bytes]),
      size: bytes.length,
      type: "application/json",
      sha256: sha256Bytes(bytes),
    };
  };

  /**
   * A file past PART_BYTES read back the way it went: a PART_BYTES range at a time, each written at its
   * offset and tried again on its own, so no answer carries more than a write did, and a dropped
   * connection costs one range, not the whole pack. One request, and one R2 call, each.
   */
  async function getParts(key: string, file: string, size: number) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    truncateSync(file, size);
    for (let at = 0; at < size; at += PART_BYTES) {
      const end = Math.min(at + PART_BYTES, size) - 1;
      const want = `bytes ${String(at)}-${String(end)}/${String(size)}`;
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await send(
            "GET",
            key,
            "",
            undefined,
            end - at + 1,
            `bytes=${String(at)}-${String(end)}`,
          );
          if (r.status !== 206) return await refused(r, `GET ${key} ${want}`);
          const said = r.headers.get("content-range");
          if (said !== want) {
            await r.body?.cancel();
            throw new Error(`GET ${key}: ${String(said)}, expected ${want}`);
          }
          const out = createWriteStream(file, { flags: "r+", start: at });
          await pipeline(Readable.fromWeb(r.body as WebReadableStream), out);
          if (out.bytesWritten !== end - at + 1)
            throw new Error(
              `GET ${key} ${want}: ${String(out.bytesWritten)} bytes came`,
            );
          break;
        } catch (e) {
          if (attempt >= 5) throw e;
          await new Promise((d) => setTimeout(d, 250 * 2 ** attempt));
        }
      }
    }
  }

  /**
   * A file past PART_BYTES: begun, sent a part at a time (each with its own sha256, sent again if the
   * egress says it arrived changed), completed, then read back: the stored object must hash to
   * `sha256`, since R2 keeps no checksum of a write in parts. Dropped if a part can't be sent.
   */
  async function putParts(
    key: string,
    file: string,
    size: number,
    sha256: string,
  ): Promise<void> {
    const begun = await send("POST", key, "?uploads");
    if (begun.status !== 200) await refused(begun, `POST ${key}?uploads`);
    const { uploadId } = (await begun.json()) as { uploadId: string };
    const id = `?uploadId=${encodeURIComponent(uploadId)}`;
    const parts: { partNumber: number; etag: string }[] = [];
    try {
      for (let n = 1, at = 0; at < size; n++, at += PART_BYTES) {
        const end = Math.min(at + PART_BYTES, size);
        const range = { start: at, end: end - 1 };
        const r = await send("PUT", key, `${id}&partNumber=${String(n)}`, {
          stream: () => createReadStream(file, range),
          size: end - at,
          sha256: await sha256File(file, range),
        });
        if (r.status !== 200) await refused(r, `PUT ${key} part ${String(n)}`);
        parts.push((await r.json()) as { partNumber: number; etag: string });
      }
      const done = await send("POST", key, id, json({ parts }));
      if (done.status !== 200) await refused(done, `POST ${key} (complete)`);
      await done.arrayBuffer();
    } catch (e) {
      await send("DELETE", key, id).then(
        (r) => r.arrayBuffer(),
        () => undefined,
      );
      throw e;
    }
    const stored = await head(key);
    if (stored?.sha256 !== sha256)
      throw new StoredChanged(key, sha256, stored?.sha256 ?? null);
    await mark(key, sha256);
  }

  /**
   * The marker that vouches for an object in parts, once it's been read back and found whole
   * (the egress's MARKER_SUFFIX): best effort, since without it the object is only read back again.
   */
  async function mark(key: string, sha256: string): Promise<void> {
    const bytes = Buffer.from(sha256);
    const r = await send("PUT", `${key}.sha256`, "", {
      stream: () => Readable.from([bytes]),
      size: bytes.length,
      type: "text/plain",
      sha256: sha256Bytes(bytes),
    }).catch(() => undefined);
    await r?.arrayBuffer();
  }

  async function head(key: string): Promise<Stored | null> {
    const r = await send("HEAD", key, "");
    if (r.status === 404) return null;
    if (r.status !== 200) return refused(r, `HEAD ${key}`);
    // The egress's OBJECT_SIZE and Content-Digest (apps/engine/src/backup-egress.ts): a HEAD's
    // content-length needn't survive workerd. Missing or unreadable fails, rather than reading as
    // missing and sending a locked object again.
    const size = Number(r.headers.get("x-object-size") ?? "");
    if (!Number.isSafeInteger(size) || size < 0)
      throw new Error(`HEAD ${key}: no object size in the answer`);
    const sum = sha256OfDigest(r.headers.get(CONTENT_DIGEST));
    if (sum === undefined)
      throw new Error(`HEAD ${key}: no sha-256 Content-Digest in the answer`);
    // The egress's OBJECT_PROVED: "read" when it read the object back to answer.
    return {
      size,
      sha256: sum,
      read: r.headers.get("x-object-proved") === "read",
    };
  }

  return {
    head,
    mark,
    async put(key, file, sha256) {
      const size = statSync(file).size;
      if (size > PART_BYTES) return putParts(key, file, size, sha256);
      const r = await send("PUT", key, "", {
        stream: () => createReadStream(file),
        size,
        sha256,
      });
      if (r.status !== 200) await refused(r, `PUT ${key}`);
      await r.arrayBuffer();
    },
    async getJson<T>(key: string): Promise<T | null> {
      const r = await send("GET", key, "");
      if (r.status === 404) {
        await r.arrayBuffer();
        return null;
      }
      if (r.status !== 200) return refused(r, `GET ${key}`);
      return (await r.json()) as T;
    },
    async putJson(key, value) {
      const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
      const r = await send("PUT", key, "", {
        stream: () => Readable.from([bytes]),
        size: bytes.length,
        type: "application/json",
        sha256: sha256Bytes(bytes),
      });
      if (r.status !== 200) await refused(r, `PUT ${key}`);
      await r.arrayBuffer();
    },
    async download(key, file, size) {
      // How large it is decides how it's read: what the caller expects, else what the bucket says.
      const whole = size ?? (await head(key))?.size;
      if (whole === undefined) throw new Error(`GET ${key}: no such object`);
      if (whole > PART_BYTES) {
        await getParts(key, file, whole);
        return statSync(file).size;
      }
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await send("GET", key, "", undefined, size ?? 0);
          if (r.status !== 200) return await refused(r, `GET ${key}`);
          mkdirSync(dirname(file), { recursive: true });
          await pipeline(
            Readable.fromWeb(r.body as WebReadableStream),
            createWriteStream(file),
          );
          const got = statSync(file).size;
          if (size !== undefined && got !== size)
            throw new Error(`GET ${key}: ${got} bytes, expected ${size}`);
          return got;
        } catch (e) {
          if (attempt >= 5) throw e;
          await new Promise((d) => setTimeout(d, 250 * 2 ** attempt));
        }
      }
    },
  };
}

/**
 * The bucket named by the environment: BACKUP_BUCKET_URL, the scheduled backup's, through BackupEgress
 * (bindingTarget); or else BACKUP_R2_ENDPOINT (R2's S3 API for the account, or any S3 endpoint),
 * BACKUP_R2_BUCKET, BACKUP_R2_ACCESS_KEY_ID and BACKUP_R2_SECRET_ACCESS_KEY (a token for that bucket
 * alone), and BACKUP_R2_REGION ("auto", R2's, if unset), an operator's own copy. The names it lacks,
 * or the bucket.
 */
export function targetFromEnv(
  get: (name: string) => string | undefined,
): Target | string[] {
  const through = get("BACKUP_BUCKET_URL");
  if (through !== undefined && through !== "") return bindingTarget(through);
  const names = [
    "BACKUP_R2_ENDPOINT",
    "BACKUP_R2_BUCKET",
    "BACKUP_R2_ACCESS_KEY_ID",
    "BACKUP_R2_SECRET_ACCESS_KEY",
  ] as const;
  const missing = names.filter((n) => get(n) === undefined);
  if (missing.length > 0) return missing;
  return s3Target({
    endpoint: get("BACKUP_R2_ENDPOINT")!,
    bucket: get("BACKUP_R2_BUCKET")!,
    accessKeyId: get("BACKUP_R2_ACCESS_KEY_ID")!,
    secretAccessKey: get("BACKUP_R2_SECRET_ACCESS_KEY")!,
    region: get("BACKUP_R2_REGION") ?? "auto",
  });
}

/** The Monday (UTC) of the week `at` falls in, as yyyy-mm-dd: the generation its packs go in. */
export function weekOf(at: string): string {
  const t = new Date(at);
  if (Number.isNaN(t.getTime()))
    throw new Error(`a backup's time is ISO 8601, not ${at}`);
  const monday = new Date(
    Date.UTC(
      t.getUTCFullYear(),
      t.getUTCMonth(),
      t.getUTCDate() - ((t.getUTCDay() + 6) % 7),
    ),
  );
  return monday.toISOString().slice(0, 10);
}

/**
 * Run `each` over `items`, `width` at a time. After a failure none more is started, and the first
 * failure is thrown once those already going have ended, so nothing is still writing when it returns.
 */
export async function pool<T>(
  items: readonly T[],
  width: number,
  each: (t: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (failed === undefined && next < items.length) {
        try {
          await each(items[next++]!);
        } catch (error) {
          failed ??= { error };
        }
      }
    }),
  );
  if (failed !== undefined) throw failed.error;
}

function* files(root: string): Generator<string> {
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.isFile()) yield p;
  }
}

export interface Uploaded {
  entry: IndexEntry;
  packsSent: number;
  packsHeld: number;
  others: number;
  bytes: number;
  /** Stored pack copies found not to be what their key names, and passed over: each wants a look. */
  damaged: string[];
  /** How the sending went, for the run's log: its time, the calls it made and how long they took. */
  took: {
    /** From the first file to the index entry, verifying not included. */
    seconds: number;
    /** HEADs and writes (a write in parts counts once), each one request or more to the bucket. */
    calls: number;
    /** Their mean time, in ms: with UPLOAD_WIDTH of them at once, what bounds a run of small files. */
    meanMs: number;
    /** How many files were sent at once: UPLOAD_WIDTH. */
    width: number;
    /** The Container's largest resident set while sending, in MiB, read after each file. */
    peakRssMiB: number;
  };
}

/**
 * How many files are sent at once. A backup is mostly small files (the 2026-12-17 09:17 run: 9,391
 * of 9,394), so what bounds it is a request's round trip through BackupEgress, not the bandwidth:
 * 8 at a time took 546 s for 602 MiB, about 230 ms a call. A large file still goes a part at a time,
 * so at most this many parts (each PART_BYTES, streamed from disk) are in flight.
 */
const UPLOAD_WIDTH = 16;

/** How many keys a pack may try in a week: its own, then `.2` and `.3` past copies stored damaged. */
const PACK_KEYS = 3;

/**
 * Put a whole backup folder into `target` under `host`. Every repository the backup lists as done
 * is checked with `verify` first (backup.ts's verifyExport), and nothing is sent unless all are
 * whole. A pack already in the bucket this week, its stored sha256 its own, isn't sent again. The index entry is
 * written last; uploading the same backup again replaces its entry. `sha` is the githost commit the
 * instance ran (12 to 40 hex); null takes the `version` backup.json recorded. With `index: false`
 * the entry is returned and not written: the scheduled run reads its copy back first (readBack),
 * then writes it with what that found (addToIndex), so an entry never says verified before it was.
 */
export async function upload(
  dir: string,
  host: string,
  given: string | null,
  target: Target,
  verify: (dir: string) => Promise<string[]>,
  opts: { index?: boolean } = {},
): Promise<Uploaded> {
  const backup = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")) as {
    at: string;
    version?: string;
    done: string[];
    projects?: string[] | null;
    failed: unknown[];
  };
  const sha = given ?? backup.version;
  if (sha === undefined)
    throw new Error(
      "backup.json has no version (the instance didn't say what it ran): give the githost commit",
    );
  if (!/^[0-9a-f]{12,40}$/.test(sha))
    throw new Error(
      `a backup's version is a githost commit of 12 to 40 hex, not ${sha}`,
    );
  const bad: string[] = [];
  for (const name of backup.done) {
    const p = await verify(join(dir, ...name.split("/")));
    if (p.length > 0) bad.push(`${name}: ${p.join("; ")}`);
  }
  for (const name of backup.projects ?? []) {
    const p = await verify(projectDir(dir, name));
    if (p.length > 0) bad.push(`Project ${name}: ${p.join("; ")}`);
  }
  if (bad.length > 0)
    throw new Error(
      `${bad.length} repositories or Projects don't verify, so nothing was uploaded:\n${bad.join("\n")}`,
    );

  const prefix = `backups/${backup.at.replace(/[-:]|\.\d{3}/g, "")}-${sha.slice(0, 12)}`;
  const week = weekOf(backup.at);
  const packOf = (rel: string): string | undefined =>
    backup.done.find((n) => rel.startsWith(`${n}/objects/packs/`));
  const listed: FileList["files"] = [];
  const out = {
    packsSent: 0,
    packsHeld: 0,
    others: 0,
    bytes: 0,
    damaged: [] as string[],
  };
  const started = Date.now();
  const calls = { n: 0, ms: 0 };
  let peakRss = process.memoryUsage.rss();
  const timed = async <R>(call: () => Promise<R>): Promise<R> => {
    const t = Date.now();
    try {
      return await call();
    } finally {
      calls.n++;
      calls.ms += Date.now() - t;
    }
  };
  await pool([...files(dir)], UPLOAD_WIDTH, async (file) => {
    const path = relative(dir, file).split(sep).join("/");
    const size = statSync(file).size;
    const sha256 = await sha256File(file);
    const repo = packOf(path);
    try {
      if (repo !== undefined) {
        // The week's copy of exactly this content: the first key whose stored copy is it, or none yet.
        const base = `${host}/packs/${week}/${repo}/${path.slice(`${repo}/objects/packs/`.length)}.${sha256}`;
        for (let n = 1; ; n++) {
          const key = n === 1 ? base : `${base}.${String(n)}`;
          const stored = await timed(() => target.head(key));
          if (stored?.sha256 === sha256) {
            // Proved by a read just now (in parts, and no marker yet): marked, so it's read no more.
            if (stored.read === true && target.mark !== undefined)
              await timed(() => target.mark!(key, sha256));
            listed.push({ path, key, size, sha256 });
            out.packsHeld++;
            return;
          }
          if (stored === null) {
            await timed(() => target.put(key, file, sha256));
            listed.push({ path, key, size, sha256 });
            out.packsSent++;
            out.bytes += size;
            return;
          }
          // A copy that isn't this pack, which the bucket's lock keeps: past it, to the next key.
          out.damaged.push(key);
          if (n >= PACK_KEYS)
            throw new Error(
              `${path}: ${String(n)} stored copies under ${base} aren't it, so it wasn't stored`,
            );
        }
      }
      const key = `${host}/${prefix}/${path}`;
      // Sent before, by a run of the same backup that stopped short: the bucket may lock what's
      // there against overwriting (restore-plan's bucket locks). Kept only if it's this file.
      const stored = await timed(() => target.head(key));
      if (stored !== null && stored.sha256 !== sha256)
        throw new Error(
          `${key}: a stored copy that isn't this file (sha256 ${stored.sha256 ?? "unknown"}), locked`,
        );
      listed.push({ path, key, size, sha256 });
      if (stored !== null) return;
      await timed(() => target.put(key, file, sha256));
      out.others++;
      out.bytes += size;
    } finally {
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
    }
  });
  const took = {
    seconds: Math.round((Date.now() - started) / 1000),
    calls: calls.n,
    meanMs: calls.n === 0 ? 0 : Math.round(calls.ms / calls.n),
    width: UPLOAD_WIDTH,
    peakRssMiB: Math.round(peakRss / 2 ** 20),
  };
  listed.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  // Written once: under a bucket lock, a second write of the same backup's files would be refused.
  // A second run of the same backup lists the same files, the same keys found the same way.
  if ((await target.head(`${host}/${prefix}/files.json`)) === null)
    await target.putJson(`${host}/${prefix}/files.json`, {
      sha,
      at: backup.at,
      files: listed,
    } satisfies FileList);
  if ((await target.head(`${host}/${prefix}/verify.json`)) === null)
    await target.putJson(`${host}/${prefix}/verify.json`, {
      at: new Date().toISOString(),
      repositories: backup.done.length,
      problems: {},
    });

  const entry: IndexEntry = {
    at: backup.at,
    sha,
    dir: prefix,
    verified: true,
    repositories: backup.done.length,
    failed: backup.failed.length,
  };
  if (opts.index !== false) await addToIndex(target, host, entry);
  return { entry, ...out, took };
}

/** `entry` at the head of `host`'s index.json, replacing one for the same backup: the last write of a run. */
export async function addToIndex(
  target: Target,
  host: string,
  entry: IndexEntry,
): Promise<void> {
  const index = (await target.getJson<{ backups: IndexEntry[] }>(
    `${host}/index.json`,
  )) ?? { backups: [] };
  index.backups = [entry, ...index.backups.filter((e) => e.dir !== entry.dir)];
  await target.putJson(`${host}/index.json`, index);
}

/**
 * One listed file brought out of the bucket into `file` and checked against the sha256 files.json
 * gives it, fetched again if it arrives changed, up to three times: its bytes. A list from before
 * sha256s (2026-12-17) is checked by size alone, as download() always did.
 */
async function fetchListed(
  target: Target,
  f: FileList["files"][number],
  file: string,
): Promise<number> {
  let bytes = 0;
  for (let attempt = 1; ; attempt++) {
    bytes += await target.download(f.key, file, f.size);
    if (f.sha256 === undefined) return bytes;
    const got = await sha256File(file);
    if (got === f.sha256) return bytes;
    if (attempt >= 3)
      throw new Error(
        `${f.key}: arrived as sha256 ${got} three times, not the ${f.sha256} it was stored as`,
      );
  }
}

export interface Downloaded {
  entry: IndexEntry;
  fetched: number;
  held: number;
  bytes: number;
  repositories: string[];
}

/**
 * Bring a backup out of `target` into `dir`: the newest verified one, or the one whose folder is
 * `chosen`. One in which some repositories failed is still the newest copy of every other one, so it
 * isn't passed over for an older one; `entry.failed` says how many it lacks, named in its backup.json. A file already in `dir` that is
 * the listed one (its sha256, or its size in a list from before sha256s) is kept, so an interrupted download resumes.
 * Each file fetched is checked against its listed sha256, and fetched again if it arrived changed. Every repository is checked with `verify` after; restore it on githost `entry.sha`.
 */
export async function download(
  host: string,
  dir: string,
  target: Target,
  verify: (dir: string) => Promise<string[]>,
  chosen?: string,
): Promise<Downloaded> {
  const index = await target.getJson<{ backups: IndexEntry[] }>(
    `${host}/index.json`,
  );
  if (index === null) throw new Error(`${host} has no backups in this bucket`);
  const entry =
    chosen === undefined
      ? index.backups.find((e) => e.verified)
      : index.backups.find((e) => e.dir === chosen);
  if (entry === undefined)
    throw new Error(
      chosen === undefined
        ? `${host} has no verified backup`
        : `${host} has no backup ${chosen}`,
    );
  const list = await target.getJson<FileList>(
    `${host}/${entry.dir}/files.json`,
  );
  if (list === null)
    throw new Error(
      `${host}/${entry.dir} has no files.json, so it can't be read back`,
    );
  const out = { fetched: 0, held: 0, bytes: 0 };
  await pool(list.files, 8, async (f) => {
    const file = join(dir, ...f.path.split("/"));
    // A file already here is kept only if it's this one: by its sha256 where the list gives it.
    if (
      existsSync(file) &&
      statSync(file).size === f.size &&
      (f.sha256 === undefined || (await sha256File(file)) === f.sha256)
    ) {
      out.held++;
      return;
    }
    // Awaited first: `out.bytes += await …` would read the total before the fetch, and lose every one
    // that ended meanwhile.
    const bytes = await fetchListed(target, f, file);
    out.bytes += bytes;
    out.fetched++;
  });
  const repositories = [
    ...new Set(
      list.files
        .map((f) => /^([^/]+\/[^/]+)\/contents\.json$/.exec(f.path)?.[1])
        .filter((n): n is string => n !== undefined),
    ),
  ];
  const bad: string[] = [];
  for (const r of repositories) {
    const p = await verify(join(dir, ...r.split("/")));
    if (p.length > 0) bad.push(`${r}: ${p.join("; ")}`);
  }
  for (const { path } of list.files) {
    const project = projectOfContents(path);
    if (project === undefined) continue;
    const p = await verify(projectDir(dir, project));
    if (p.length > 0) bad.push(`Project ${project}: ${p.join("; ")}`);
  }
  if (bad.length > 0)
    throw new Error(
      `${bad.length} repositories or Projects don't verify:\n${bad.join("\n")}`,
    );
  return { entry, ...out, repositories };
}

/** Repositories read back at once, 8 files each: the disk a read-back takes is this many repositories'. */
const READBACK_WIDTH = 4;

/** What reading a backup back from its bucket found: counts, and each repository's problems. */
export interface ReadBack {
  repositories: number;
  verified: number;
  files: number;
  bytes: number;
  /** By repository (owner/name), `(other files)` or `(bytes)`, what didn't verify or didn't come back. Never logged: it names them. */
  problems: Record<string, string[]>;
}

/**
 * Read the backup in `prefix` back out of `target` and verify it: every file against the sha256
 * files.json lists for it (so a copy stored or read changed is caught, packs included), then every
 * repository against its own export's checksums with `verify`. READBACK_WIDTH repositories at a time,
 * each in a folder of `scratch` emptied after it, so the disk it takes is that many repositories'. Run after upload and before the
 * index entry, so the entry says whether the copy in the bucket reads back whole, not only whether
 * the files sent were. `progress` is told after each repository, with counts only.
 */
export async function readBack(
  host: string,
  prefix: string,
  target: Target,
  verify: (dir: string) => Promise<string[]>,
  scratch: string,
  progress?: (done: number, of: number, bytes: number) => void,
): Promise<ReadBack> {
  const list = await target.getJson<FileList>(`${host}/${prefix}/files.json`);
  if (list === null)
    throw new Error(
      `${host}/${prefix} has no files.json, so it can't be read back`,
    );
  const repos = new Map<string, FileList["files"]>();
  for (const f of list.files) {
    const m = /^([^/]+\/[^/]+)\/contents\.json$/.exec(f.path);
    if (m !== null) repos.set(m[1]!, []);
  }
  const others: FileList["files"] = [];
  for (const f of list.files) {
    const repo = /^([^/]+\/[^/]+)\//.exec(f.path)?.[1];
    const held = repo === undefined ? undefined : repos.get(repo);
    if (held === undefined) others.push(f);
    else held.push(f);
  }
  const out: ReadBack = {
    repositories: repos.size,
    verified: 0,
    files: 0,
    bytes: 0,
    problems: {},
  };
  const fetch = (fs: FileList["files"], into: string): Promise<void> =>
    pool(fs, 8, async (f) => {
      // Awaited first, as in download: several end at once.
      const bytes = await fetchListed(
        target,
        f,
        join(into, ...f.path.split("/")),
      );
      out.bytes += bytes;
      out.files++;
    });
  let n = 0;
  rmSync(scratch, { recursive: true, force: true });
  // READBACK_WIDTH repositories at once, each in a folder of its own emptied after it.
  await pool(
    [...repos.entries()].map((r, i) => [i, ...r] as const),
    READBACK_WIDTH,
    async ([i, repo, fs]) => {
      const own = join(scratch, String(i));
      try {
        await fetch(fs, own);
        const p = await verify(join(own, ...repo.split("/")));
        if (p.length > 0) out.problems[repo] = p;
        else out.verified++;
      } catch (e) {
        out.problems[repo] = [(e as Error).message];
      }
      rmSync(own, { recursive: true, force: true });
      progress?.(++n, repos.size, out.bytes);
    },
  );
  // The accounts, the Projects and the backup's own record, each file against its sha256.
  rmSync(scratch, { recursive: true, force: true });
  try {
    await fetch(others, scratch);
  } catch (e) {
    out.problems["(other files)"] = [(e as Error).message];
  }
  rmSync(scratch, { recursive: true, force: true });
  // With every file back, at least the bytes the list gives came (more where one was fetched again):
  // fewer means something here claims what it didn't read.
  const listed = list.files.reduce((n, f) => n + f.size, 0);
  if (Object.keys(out.problems).length === 0 && out.bytes < listed)
    out.problems["(bytes)"] = [
      `${String(out.bytes)} bytes read back of the ${String(listed)} files.json lists`,
    ];
  return out;
}
