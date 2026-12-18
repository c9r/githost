// BackupEgress: the way to githost from the instance's backup Container (backup-domain.ts; docs/selfhost/
// backup.md, "Scheduled backups"). Its script (scripts/backup-scheduled.ts) calls http://githost.internal,
// which BackupDomain intercepts for this, and holds no githost credential: each call is rebuilt here from
// its parts and goes on to the instance's public origin with a seal made here for that one call, good
// for a minute, which api takes only on the routes a backup reads (apps/api/src/admin/instance-export.ts).
// Whatever the Container sent as its credential stays here.
//
// The bucket the backup goes to is reached here too, under /bucket/ (BUCKET_PATH): the engine's R2 binding
// to it, so the Container holds no token for it either. What it may do there is what an upload and a
// download need and no more: read an object, write one under the instance's own host (whole, or in
// parts for one past PART_BYTES), and drop a write in parts it started. It can't delete or list
// anything, and the bucket's own locks still refuse an overwrite under backups/ and packs/.
//
// Every write carries the sha256 the Container computed of what it sent (RFC 9530's Content-Digest), and nothing
// is stored that doesn't match it: a whole object goes to R2 with it, which refuses a body that
// differs, and a part is hashed here as it streams through and answered 502 if it arrived changed,
// so the Container sends it again. A HEAD answers the stored object's sha256 (its Content-Digest): the
// checksum R2 kept, or for one written in parts, which R2 keeps none of, its bytes read back and
// hashed here. So the Container can tell a stored copy that's whole from one of the same size that
// isn't (2026-12-17: a pack stored with 4 KiB blocks out of place, at its full length, and kept by
// every backup after as "already there").
//
// At the end of its run the Container says what it did, at POST /report (REPORT_PATH): checked here
// (lib's parseReport, at most REPORT_MAX_BYTES) and kept by BackupDomain with the run, where only a site
// administrator reads it (api's GET /api/admin/backup), since it names repositories. One subrequest.
//
// At most three subrequests a request: the call itself (to the origin, both ways streamed, a redirect
// handed back and never followed; or one R2 call, its body streamed at its stated length, or for a
// HEAD of an object R2 kept no sha256 of, up to three: its head, its marker, and with none its bytes),
// and, when a write or a read was accepted, telling BackupDomain, which keeps the Container from being
// stopped as idle while it works (backup-domain.ts IDLE_MS). A read counts: the run's read-back
// (backup-upload.ts readBack) is nothing but reads for as long as a whole download takes, longer
// than IDLE_MS on githost.ai's first run with sha256 keys. A HEAD tells it nothing, so its three are its all.
import {
  REPORT_MAX_BYTES,
  parseReport,
  type BackupReportBody,
} from "@githost/lib/backup-run";
import {
  CONTENT_DIGEST,
  contentDigest,
  sha256OfDigest,
} from "@githost/lib/content-digest";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** The host the backup script calls: its GITHOST_URL (backup-domain.ts). */
const BACKUP_EGRESS_HOST = "githost.internal";

/** The request headers passed on, all the backup's client sends but its credential. */
const HEADERS = [
  "accept",
  "content-length",
  "content-type",
  "user-agent",
] as const;

/** Where the run's report goes, on githost.internal (scripts/backup-scheduled.ts). */
const REPORT_PATH = "/report";

/** Where the bucket is, on githost.internal: `/bucket/<host>/<key>` (scripts/backup-upload.ts bindingTarget). */
const BUCKET_PATH = "/bucket/";
/**
 * The header a HEAD answers an object's size in. Not content-length: workerd sets that from the
 * body, and a HEAD's is null, so a stated one may arrive as 0 or not at all, and every stored pack
 * would look missing and be sent again, into the bucket lock's refusal (rev-eng).
 */
const OBJECT_SIZE = "x-object-size";
/**
 * How a HEAD knows the sha256 it answers: R2's own checksum of a whole write ("checksum"), the
 * marker written once an object in parts was read back and proved ("marker"), or a read of it now
 * ("read"), after which the Container writes its marker, so the next run reads it no more.
 */
const OBJECT_PROVED = "x-object-proved";
type ProvedBy = "checksum" | "marker" | "read";
/**
 * Where an object written in parts has its sha256 kept, once it was read back and found to be what
 * was sent: `<key>.sha256`, a whole write (so R2 checks it too) of the 64 hex. Written only after
 * that proof, so its being there vouches for the object; a stored object that failed its proof has
 * none, and is read back every time.
 */
const MARKER_SUFFIX = ".sha256";

/** The sha256 an object's marker gives, or null for none, or one that isn't 64 hex (read it back then). */
async function markerOf(
  bucket: BackupBucket,
  key: string,
): Promise<string | null> {
  const got = await bucket.get(key + MARKER_SUFFIX);
  if (got === null) return null;
  if (got.size > 128) {
    await got.body.cancel();
    return null;
  }
  const text = (await new Response(got.body).text()).trim();
  return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

/**
 * The most one write carries: an object put whole, or one part of one put in parts. A Container's
 * outbound handler takes a body of at most 100 MiB; R2 wants every part but the last the same size,
 * at least 5 MiB. The script cuts at exactly this.
 */
const PART_BYTES = 32 * 2 ** 20;

/** Part of an object to read: `length` bytes from `offset`, as R2's get takes it. */
interface BucketRange {
  readonly offset: number;
  readonly length: number;
}

/**
 * A read's Range header as the egress takes it: `bytes=<start>-<end>`, both given, end ≥ start, at
 * most PART_BYTES long, the same bound as a write, so no answer carries more than a write may. Absent
 * is the whole object (null); anything else is refused, never handed to R2 as it came.
 */
function rangeOf(header: string | null): BucketRange | null | "refused" {
  if (header === null) return null;
  const m = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(header);
  if (m === null) return "refused";
  const start = Number(m[1]),
    end = Number(m[2]);
  if (end < start || end - start + 1 > PART_BYTES) return "refused";
  return { offset: start, length: end - start + 1 };
}

/** A part R2 took: what completing the write names. */
interface BucketPart {
  readonly partNumber: number;
  readonly etag: string;
}

/** A stored object: its size, and its sha256 as hex when R2 kept one (a whole write's; never a write in parts'). */
interface BucketObject {
  readonly size: number;
  readonly sha256: string | null;
}

/**
 * The backup bucket, as the egress uses it: the engine's R2 binding (index.ts adapts it, each body
 * streamed through a FixedLengthStream of its stated length). One R2 call each.
 */
interface BackupBucket {
  /** The object, or null when there's none. */
  head(key: string): Promise<BucketObject | null>;
  /** The object's bytes read back and hashed: its size and sha256, or null when there's none. */
  digest(key: string): Promise<{ size: number; sha256: string } | null>;
  /** The object, or `range` of it; `size` is the whole object's either way. */
  get(
    key: string,
    range?: BucketRange,
  ): Promise<{
    readonly body: ReadableStream<Uint8Array>;
    readonly size: number;
  } | null>;
  /** Store it only if it hashes to `sha256` (hex); else throw, and store nothing. */
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    sha256: string,
  ): Promise<void>;
  /** A write in parts begun: its id. */
  begin(key: string): Promise<string>;
  /** A part sent, with the sha256 (hex) of the bytes that went on to R2. */
  part(
    key: string,
    uploadId: string,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
  ): Promise<BucketPart & { readonly sha256: string }>;
  complete(
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
  ): Promise<void>;
  abort(key: string, uploadId: string): Promise<void>;
}

/** The methods a backup's calls have: reads, and an export's start and its deletion. */
const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "DELETE"]);

async function refuse(
  req: Request,
  message: string,
  status = 403,
): Promise<Response> {
  if (!req.bodyUsed) await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status, type: "backup-egress", message }),
  );
}

const json = (value: unknown): Response =>
  new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
  });

/**
 * The object's key from a /bucket/ path, or why it isn't one: under the instance's own host, every
 * segment a name (no empty, `.` or `..` one, which a key in R2 would keep as it is).
 */
function bucketKey(pathname: string, host: string): string | { why: string } {
  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(BUCKET_PATH.length));
  } catch {
    return { why: "the bucket's key isn't encoded as a URL path" };
  }
  const segments = key.split("/");
  if (segments[0] !== host || segments.length < 2)
    return { why: `the backup writes only under its own host, ${host}/` };
  if (segments.some((s) => s === "" || s === "." || s === ".."))
    return { why: "a key's segments are names: none empty, . or .." };
  return key;
}

/** The body's stated length, when it's one this takes: up to PART_BYTES. */
function sizeOf(req: Request): number | { why: string } {
  const stated = req.headers.get("content-length");
  const size = stated === null ? NaN : Number(stated);
  if (!Number.isSafeInteger(size) || size < 0)
    return { why: "a write to the bucket states its content-length" };
  if (size > PART_BYTES)
    return {
      why: `a write carries at most ${String(PART_BYTES)} bytes: put a larger object in parts`,
    };
  return size;
}

/** The sha256 a write states of its body: 64 hex, lowercased. */
function sha256Of(req: Request): string | { why: string } {
  return (
    sha256OfDigest(req.headers.get(CONTENT_DIGEST)) ?? {
      why: "a write to the bucket states its body's sha256 (Content-Digest: sha-256=:<base64>:)",
    }
  );
}

/** A part's number, R2's 1 to 10000. */
function partNumberOf(v: string | null): number | null {
  const n = v === null ? NaN : Number(v);
  return Number.isSafeInteger(n) && n >= 1 && n <= 10_000 ? n : null;
}

const isPart = (v: unknown): v is BucketPart =>
  typeof v === "object" &&
  v !== null &&
  partNumberOf(String(Reflect.get(v, "partNumber"))) !== null &&
  typeof Reflect.get(v, "etag") === "string";

/** A call to the bucket: one R2 call (BackupBucket), and the answer the script's bindingTarget reads. */
async function bucketCall(
  req: Request,
  url: URL,
  bucket: BackupBucket,
  host: string,
): Promise<Response> {
  const key = bucketKey(url.pathname, host);
  if (typeof key !== "string") return refuse(req, key.why);
  const q = url.searchParams;
  const uploadId = q.get("uploadId");
  const body = req.body ?? new Blob([]).stream();
  if (req.method === "HEAD" || req.method === "GET") {
    if (req.method === "HEAD") {
      const head = await bucket.head(key);
      if (head === null) return new Response(null, { status: 404 });
      const answer = (size: number, sha256: string, from: ProvedBy) =>
        new Response(null, {
          headers: {
            [OBJECT_SIZE]: String(size),
            [CONTENT_DIGEST]: contentDigest(sha256),
            [OBJECT_PROVED]: from,
          },
        });
      if (head.sha256 !== null)
        return answer(head.size, head.sha256, "checksum");
      // Written in parts, so R2 kept no sha256: its marker's, if one was written once it was proved;
      // whatever the marker says, even what the Container didn't ask about, so a mismatch is seen.
      const marked = await markerOf(bucket, key);
      if (marked !== null) return answer(head.size, marked, "marker");
      const read = await bucket.digest(key);
      return read === null
        ? new Response(null, { status: 404 })
        : answer(read.size, read.sha256, "read");
    }
    const range = rangeOf(req.headers.get("range"));
    if (range === "refused")
      return refuse(
        req,
        `a read takes Range: bytes=<start>-<end>, at most ${String(PART_BYTES)} bytes`,
        416,
      );
    const got = await bucket.get(key, range ?? undefined);
    if (got === null) return new Response("no such object", { status: 404 });
    if (range === null)
      return new Response(got.body, {
        headers: {
          "content-length": String(got.size),
          [OBJECT_SIZE]: String(got.size),
        },
      });
    // R2 gives what there is of the range; one that starts past the end is none of it.
    const length = Math.max(0, Math.min(range.length, got.size - range.offset));
    if (length === 0) {
      await got.body.cancel();
      return new Response(null, {
        status: 416,
        headers: {
          "content-range": `bytes */${String(got.size)}`,
          [OBJECT_SIZE]: String(got.size),
        },
      });
    }
    return new Response(got.body, {
      status: 206,
      headers: {
        "content-length": String(length),
        "content-range": `bytes ${String(range.offset)}-${String(range.offset + length - 1)}/${String(got.size)}`,
        [OBJECT_SIZE]: String(got.size),
      },
    });
  }
  if (req.method === "POST" && q.has("uploads"))
    return json({ uploadId: await bucket.begin(key) });
  if (uploadId === null || uploadId === "") {
    if (req.method !== "PUT")
      return refuse(
        req,
        "the bucket takes HEAD, GET, PUT, and a write in parts",
      );
    const size = sizeOf(req);
    if (typeof size !== "number") return refuse(req, size.why, 413);
    const sha256 = sha256Of(req);
    if (typeof sha256 !== "string") return refuse(req, sha256.why, 400);
    try {
      await bucket.put(key, body, size, sha256);
    } catch (e) {
      // R2 refused it, most likely as not matching its sha256: it arrived changed. Nothing was
      // stored, and a 502 is sent again by the Container.
      return refuse(
        req,
        `${key} wasn't stored: ${e instanceof Error ? e.message : String(e)}`,
        502,
      );
    }
    return new Response(null, { status: 200 });
  }
  if (req.method === "PUT") {
    const partNumber = partNumberOf(q.get("partNumber"));
    if (partNumber === null)
      return refuse(req, "a part's number is 1 to 10000", 400);
    const size = sizeOf(req);
    if (typeof size !== "number") return refuse(req, size.why, 413);
    const sha256 = sha256Of(req);
    if (typeof sha256 !== "string") return refuse(req, sha256.why, 400);
    const sent = await bucket.part(key, uploadId, partNumber, body, size);
    // A part that arrived changed is sent again under the same number, which replaces it.
    if (sent.sha256 !== sha256)
      return refuse(
        req,
        `part ${String(partNumber)} of ${key} arrived changed (sha256 ${sent.sha256}, sent ${sha256})`,
        502,
      );
    return json({ partNumber: sent.partNumber, etag: sent.etag });
  }
  if (req.method === "POST") {
    let parts: unknown;
    try {
      parts = Reflect.get(Object(await req.json()), "parts");
    } catch {
      parts = undefined;
    }
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every(isPart))
      return refuse(
        req,
        "completing a write names its parts: {parts: [{partNumber, etag}]}",
        400,
      );
    await bucket.complete(key, uploadId, parts);
    return new Response(null, { status: 200 });
  }
  if (req.method === "DELETE") {
    await bucket.abort(key, uploadId);
    return new Response(null, { status: 204 });
  }
  return refuse(req, "the bucket takes HEAD, GET, PUT, and a write in parts");
}

/** Tell the Container's object that it was heard. It never costs the backup its answer. */
/** POST /report: the run's report, checked and kept (one call to BackupDomain); 400 or 413 for anything else. */
async function reportCall(
  req: Request,
  report: (body: BackupReportBody) => Promise<void>,
): Promise<Response> {
  if (req.method !== "POST") return refuse(req, "the report is a POST", 405);
  const stated = Number(req.headers.get("content-length") ?? "");
  if (!Number.isSafeInteger(stated) || stated < 0 || stated > REPORT_MAX_BYTES)
    return refuse(
      req,
      `a report states its content-length, at most ${String(REPORT_MAX_BYTES)} bytes`,
      413,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(await req.text());
  } catch {
    parsed = undefined;
  }
  const body = parseReport(parsed);
  if (body === undefined)
    return refuse(
      req,
      "a report is {sha, accounts, done, failed: [{what, error}], uploaded, stopped}",
      400,
    );
  await report(body);
  return new Response(null, { status: 204 });
}

async function said(heard: Promise<void>): Promise<void> {
  try {
    await heard;
  } catch (e) {
    console.error(
      `backup egress: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * A call out of the backup Container: to githost's API, under a seal `mint` makes for this call. `run`
 * is whether BackupDomain started the Container this comes from (its props); nothing else calls this.
 */
async function backupEgress(
  req: Request,
  to: {
    run: boolean;
    gateway: string;
    /** The instance's name in the bucket, the only host it writes under: backupStart's BACKUP_HOST. */
    host: string;
    /** The instance-export seal, for a minute. */
    mint: () => Promise<string>;
    bucket: BackupBucket;
    heard: () => Promise<void>;
    /** Keep the run's report with the run (BackupDomain.report). */
    report: (body: BackupReportBody) => Promise<void>;
    send: (req: Request) => Promise<Response>;
  },
): Promise<Response> {
  const url = new URL(req.url);
  if (!to.run || url.hostname !== BACKUP_EGRESS_HOST)
    return refuse(req, "githost.internal answers only the backup's Container");
  if (url.pathname === REPORT_PATH) return await reportCall(req, to.report);
  if (url.pathname.startsWith(BUCKET_PATH)) {
    const answer = await bucketCall(req, url, to.bucket, to.host);
    if (answer.ok && req.method !== "HEAD") await said(to.heard());
    return answer;
  }
  // Parsing has resolved any dots: what's matched is what the origin routes by.
  if (!url.pathname.startsWith("/api/") || !METHODS.has(req.method))
    return refuse(
      req,
      "githost.internal takes only a backup's calls to /api/ and /bucket/",
    );
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("authorization", "Bearer " + (await to.mint()));
  // Unencoded, every hop: githost.ai's edge would brotli an answer, this Worker's fetch decode it, and
  // the runtime encode it again for the Container, and no step of that can be checked from either end.
  // As it is, the answer keeps the length the origin gave it, which the Container's client holds the
  // body to. The 03:17 run's export start reached the Container without its first ~20 KB (program
  // notebook port-backup-auth.md, "The lost start"); whatever lost it, a short body now fails as one.
  headers.set("accept-encoding", "identity");
  const answer = await to.send(
    new Request(new URL(url.pathname + url.search, to.gateway), {
      method: req.method,
      headers,
      body: req.body,
      // Streamed both ways (Node, which tests run in, needs it said).
      ...(req.body !== null ? { duplex: "half" } : {}),
      redirect: "manual",
    }),
  );
  if (answer.ok) await said(to.heard());
  return witnessed(answer);
}

/**
 * The header the egress states, beside api's RFC 9530 `Content-Digest`, the digest of the body as
 * it reached this Worker: `sha-256=:…:`, in the same form. Three answers have reached the Container
 * at their full length with other content (program notebook port-backup-auth.md, "The lost start";
 * the 09:17 run's program-history export, 2026-12-17), and backup.ts can't tell from its own end
 * which hop changed them. Equal to api's and not to what arrived: between this Worker and the
 * Container. Unequal to api's: before it, at the edge or in front of api.
 */
const EGRESS_DIGEST = "x-egress-digest";

/**
 * The answer with EGRESS_DIGEST, when api digested it: a JSON page api built whole, so holding it
 * here costs no more than api did. Anything else (an object's bytes) streams through untouched.
 */
async function witnessed(answer: Response): Promise<Response> {
  if (answer.body === null || !answer.headers.has("content-digest"))
    return answer;
  const bytes = await answer.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const headers = new Headers(answer.headers);
  // The bytes held are fetch's, decoded: workerd states their length, and they carry no coding.
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set(
    EGRESS_DIGEST,
    "sha-256=:" + btoa(String.fromCharCode(...sum)) + ":",
  );
  return new Response(bytes, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

export type { BackupBucket, BucketObject, BucketPart, BucketRange };
export {
  BACKUP_EGRESS_HOST,
  BUCKET_PATH,
  MARKER_SUFFIX,
  OBJECT_PROVED,
  PART_BYTES,
  backupEgress,
};
