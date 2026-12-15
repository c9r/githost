// web's `/-/img/<kid>.<exp>.<mac>/<b64url(url)>`: an outside image named by rendered Markdown,
// fetched without the viewer and served from the page host (sign.ts says how the URLs are made).
//
// Each request makes a fixed number of subrequests, whatever the image: one KV read; on a miss, at
// most MAX_HOPS fetches (the image and up to two redirects, followed by hand so each hop is
// checked) and one KV write. Cloudflare counts every redirect hop as a subrequest, so each is
// spent here.
//
// The cache is web's KV `assets` (system-design.md, "Storage"), keyed by the image's URL, not by
// the signed path, so the URLs signed on different days share one entry. An entry lives as long as
// the image's own max-age, within MIN_AGE_S and MAX_AGE_S.
//
// What it fetches: http(s) at public addresses only (target.ts), with no cookies, referer or
// credentials of the viewer's (the request is built fresh), at most MAX_BYTES, and only raster
// images and SVG. An SVG is served with a sandboxing CSP, so opened directly it runs nothing;
// inside an <img> it never does. Anything refused is a small placeholder image with the status
// that says why.

import { b64url } from "@githost/lib/bytes";
import { verifyProxyPath, type ImageProxyRing } from "./sign.ts";
import { targetRefusal } from "./target.ts";

/** The image and at most two redirects. */
export const MAX_HOPS = 3;
/** GitHub's Camo caps at 5 MB. */
export const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
/** How long an image is kept in KV and in browsers: the upstream's max-age, within these. KV's least is 60 s. */
const MIN_AGE_S = 60;
const MAX_AGE_S = 86_400;
const DEFAULT_AGE_S = 3_600;

/** The types served, by their essence (`type/subtype`, lowercased). */
const TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/apng",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
]);

/** What's kept beside an image's bytes in KV. */
interface Kept {
  type: string;
  age: number;
}

/** The part of a KV namespace the proxy uses (web's `assets`). */
export interface AssetStore {
  getWithMetadata<M>(
    key: string,
    type: "arrayBuffer",
  ): Promise<{ value: ArrayBuffer | null; metadata: M | null }>;
  put(
    key: string,
    value: ArrayBuffer,
    options: { expirationTtl: number; metadata: Kept },
  ): Promise<void>;
}

/** The upstream fetch: the global one in production, a stand-in in tests. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ImageProxyDeps {
  ring: ImageProxyRing;
  store: AssetStore;
  send: Fetcher;
  /** ms since the epoch. */
  now: number;
  /** Counts one subrequest (the page's Budget). */
  spend(what: string): void;
  /** Holds work past the response (ctx.waitUntil). */
  keep(p: Promise<unknown>): void;
}

/** Why an image wasn't served: the status and the placeholder's words. */
interface Refusal {
  status: number;
  why: string;
}

/** On every response: nothing here runs, is sniffed, or is embedded by other sites. */
const SAFE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
};

/**
 * A placeholder in place of a refused image: an outlined box that reads "Image unavailable" in
 * either theme (a mid gray on transparent), at a badge's height so a row of badges stays a row.
 */
function placeholder(r: Refusal, head: boolean): Response {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="22" viewBox="0 0 150 22" role="img" aria-label="Image unavailable: ${r.why}"><title>Image unavailable: ${r.why}</title><rect x="0.5" y="0.5" width="149" height="21" rx="4" fill="none" stroke="#8c959f"/><text x="75" y="15" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="11" fill="#8c959f" text-anchor="middle">Image unavailable</text></svg>`;
  return new Response(head ? null : svg, {
    status: r.status,
    headers: {
      ...SAFE_HEADERS,
      "content-type": "image/svg+xml",
      "cache-control": `public, max-age=${MIN_AGE_S}`,
      "x-githost-image-refused": r.why,
    },
  });
}

/** max-age from the upstream's Cache-Control, held between MIN_AGE_S and MAX_AGE_S. */
function ageOf(cc: string | null): number {
  if (cc === null) return DEFAULT_AGE_S;
  if (/(^|,)\s*(no-store|no-cache|private)\s*(,|$)/i.test(cc)) return MIN_AGE_S;
  const m = /(^|,)\s*(?:s-maxage|max-age)\s*=\s*(\d+)/i.exec(cc);
  const n = m?.[2] === undefined ? DEFAULT_AGE_S : Number(m[2]);
  return Math.min(MAX_AGE_S, Math.max(MIN_AGE_S, n));
}

/** The image at `start`, as bytes and headers, or why not. Makes at most MAX_HOPS fetches. */
async function fetchImage(
  start: string,
  deps: ImageProxyDeps,
): Promise<
  { body: Uint8Array<ArrayBuffer>; type: string; age: number } | Refusal
> {
  let url = start;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return { status: 400, why: "not a URL" };
    }
    if (targetRefusal(target) !== null)
      return { status: 403, why: "not a public address" };
    let res: Response;
    deps.spend(`image hop ${hop + 1}`);
    try {
      res = await deps.send(target.href, {
        method: "GET",
        redirect: "manual",
        // Built fresh: none of the viewer's cookies, referer or credentials, and none of ours.
        headers: {
          accept:
            "image/avif,image/webp,image/apng,image/svg+xml,image/*;q=0.8",
          "user-agent": "githost-image-proxy",
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { status: 502, why: "the image's host didn't answer" };
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (loc === null)
        return { status: 502, why: "a redirect without a location" };
      url = new URL(loc, target).href;
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      return res.status === 404 || res.status === 410
        ? { status: 404, why: "not found" }
        : { status: 502, why: `the image's host answered ${res.status}` };
    }
    const type =
      (res.headers.get("content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase() ?? "";
    if (!TYPES.has(type)) {
      await res.body?.cancel();
      return { status: 415, why: "not an image" };
    }
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) {
      await res.body?.cancel();
      return { status: 413, why: "too large" };
    }
    const body = await readCapped(res.body);
    if (body === undefined) return { status: 413, why: "too large" };
    return { body, type, age: ageOf(res.headers.get("cache-control")) };
  }
  return { status: 502, why: "too many redirects" };
}

/** The whole body, or undefined past MAX_BYTES (whatever Content-Length said). */
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_BYTES) {
      await reader.cancel();
      return undefined;
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** An image's KV key: its URL's SHA-256, so any URL fits KV's 512-byte key. */
async function keyFor(url: string): Promise<string> {
  const h = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return `img/v1/${b64url(new Uint8Array(h))}`;
}

function served(
  body: ArrayBuffer | Uint8Array<ArrayBuffer>,
  kept: Kept,
  head: boolean,
): Response {
  return new Response(head ? null : body, {
    headers: {
      ...SAFE_HEADERS,
      "content-type": kept.type,
      "content-length": String(body.byteLength),
      "cache-control": `public, max-age=${kept.age}`,
    },
  });
}

/** `GET|HEAD /-/img/…`, whose path is `path`. */
export async function imageProxy(
  method: string,
  path: string,
  deps: ImageProxyDeps,
): Promise<Response> {
  const head = method === "HEAD";
  if (method !== "GET" && !head)
    return new Response("method not allowed\n", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  const v = await verifyProxyPath(deps.ring, path, deps.now);
  if ("refused" in v)
    return placeholder(
      v.refused === "expired"
        ? { status: 410, why: "this image link has expired" }
        : { status: 403, why: "not a signed image URL" },
      head,
    );
  const key = await keyFor(v.url);
  deps.spend("assets get");
  const hit = await deps.store
    .getWithMetadata<Kept>(key, "arrayBuffer")
    .catch(() => ({ value: null, metadata: null }));
  if (hit.value !== null && hit.metadata !== null)
    return served(hit.value, hit.metadata, head);
  const got = await fetchImage(v.url, deps);
  if ("why" in got) return placeholder(got, head);
  const kept: Kept = { type: got.type, age: got.age };
  deps.spend("assets put");
  // A copy for KV: the response streams its own.
  deps.keep(
    deps.store
      .put(key, got.body.slice().buffer, {
        expirationTtl: got.age,
        metadata: kept,
      })
      .catch(() => undefined),
  );
  return served(got.body, kept, head);
}
