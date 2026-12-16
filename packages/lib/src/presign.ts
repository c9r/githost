// Presigned URLs for R2's S3 API (AWS Signature Version 4, query-string form), so a client can
// send bytes straight to the bucket, or read them from it, without passing them through a Worker.
// Signing is local crypto: it makes no subrequest.
//
// R2's S3 credentials come from an account API token: the access key id is the token's id, the
// secret its SHA-256 (docs/selfhost/deploy.md). The region is "auto". Shared by the gateway, repo's
// imports (a part's PUT) and repo's CI logs downloads (a run's logs ZIP's GET).

export type S3Credentials = { accessKeyId: string; secretAccessKey: string };

/** What a direct upload needs; undefined when the instance hasn't set it up. */
export type DirectR2 = S3Credentials & { endpoint: URL; bucket: string };

/** The settings a Worker reads them from: vars R2_S3_ENDPOINT and R2_BUCKET, the rest secrets. */
export interface R2Settings {
  R2_S3_ENDPOINT?: string | undefined;
  R2_BUCKET?: string | undefined;
  R2_ACCESS_KEY_ID?: string | undefined;
  R2_SECRET_ACCESS_KEY?: string | undefined;
}

export function directR2(env: R2Settings): DirectR2 | undefined {
  const { R2_S3_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } =
    env;
  const set = (v: string | undefined): v is string =>
    v !== undefined && v !== "";
  if (
    !set(R2_S3_ENDPOINT) ||
    !set(R2_BUCKET) ||
    !set(R2_ACCESS_KEY_ID) ||
    !set(R2_SECRET_ACCESS_KEY)
  )
    return undefined;
  let endpoint: URL;
  try {
    endpoint = new URL(R2_S3_ENDPOINT);
  } catch {
    return undefined;
  }
  return {
    endpoint,
    bucket: R2_BUCKET,
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  };
}

/** RFC 3986 encoding as SigV4 wants it: everything but unreserved characters. */
const enc = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

const text = new TextEncoder();

async function hmac(
  key: ArrayBuffer | Uint8Array<ArrayBuffer>,
  data: string,
): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", k, text.encode(data));
}

export type Presign = {
  method: string;
  /** The object's URL without a query; its path is signed as given, each segment encoded. */
  url: URL;
  /** Extra query parameters, signed with the rest. */
  query?: Record<string, string>;
  /** The request's exact Content-Length, signed with the host: a PUT of any other length fails. */
  contentLength?: number;
  region: string;
  service: string;
  credentials: S3Credentials;
  /** When the signature is made. */
  at: Date;
  /** How long it holds, in seconds (at most 7 days). */
  expires: number;
};

/** A presigned URL: the host header is signed, and a PUT's length when it's given; the payload isn't. */
export async function presign(p: Presign): Promise<string> {
  const stamp = p.at.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${p.region}/${p.service}/aws4_request`;
  const params: Record<string, string> = {
    ...p.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${p.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(p.expires),
    "X-Amz-SignedHeaders":
      p.contentLength === undefined ? "host" : "content-length;host",
  };
  const query = Object.keys(params)
    .map((k) => [enc(k), enc(params[k] ?? "")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const path = p.url.pathname
    .split("/")
    .map((s) => enc(decodeURIComponent(s)))
    .join("/");
  const canonical = [
    p.method,
    path,
    query,
    (p.contentLength === undefined
      ? ""
      : `content-length:${String(p.contentLength)}\n`) + `host:${p.url.host}\n`,
    p.contentLength === undefined ? "host" : "content-length;host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    hex(await crypto.subtle.digest("SHA-256", text.encode(canonical))),
  ].join("\n");
  let key = await hmac(
    text.encode(`AWS4${p.credentials.secretAccessKey}`),
    day,
  );
  for (const part of [p.region, p.service, "aws4_request"])
    key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return `${p.url.origin}${path}?${query}&X-Amz-Signature=${signature}`;
}

/** A presigned PUT of one part of a multipart upload to R2, path style, of exactly `bytes`. */
export function presignPart(
  r2: DirectR2,
  key: string,
  uploadId: string,
  part: number,
  bytes: number,
  at: Date,
  expires: number,
): Promise<string> {
  const url = new URL(r2.endpoint);
  url.pathname = `/${r2.bucket}/${key}`;
  url.search = "";
  return presign({
    method: "PUT",
    url,
    query: { partNumber: String(part), uploadId },
    contentLength: bytes,
    region: "auto",
    service: "s3",
    credentials: r2,
    at,
    expires,
  });
}

/**
 * A presigned GET of one object, path style, its answer's Content-Type and Content-Disposition
 * set by S3's `response-*` overrides (signed with the rest), so a download names its file.
 */
export function presignGet(
  r2: DirectR2,
  key: string,
  at: Date,
  expires: number,
  answer: { readonly contentType: string; readonly contentDisposition: string },
): Promise<string> {
  const url = new URL(r2.endpoint);
  url.pathname = `/${r2.bucket}/${key}`;
  url.search = "";
  return presign({
    method: "GET",
    url,
    query: {
      "response-content-type": answer.contentType,
      "response-content-disposition": answer.contentDisposition,
    },
    region: "auto",
    service: "s3",
    credentials: r2,
    at,
    expires,
  });
}
