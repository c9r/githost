// The image proxy: how an external image in rendered Markdown reaches a viewer without the
// viewer's browser ever asking the image's host (GitHub's Camo, in githost's shape). The engine's
// renderer (crates/engine/src/markdown.rs) rewrites every external `<img src>` to
//
//   /-/img/<mac>/<b64url(url)>
//
// where mac is the first 16 bytes of HMAC-SHA-256(k, url), k = HMAC-SHA-256(INTERNAL_SECRET,
// "githost/image-proxy/v1"). Only the renderer can mint one, so this isn't an open proxy: a URL
// nobody's Markdown named gets a 403.
//
// Each request makes a fixed number of subrequests, whatever the image: one Cache API match, at
// most MAX_HOPS fetches (the image and up to two redirects, followed by hand so each hop is
// checked), and one Cache API put. Cloudflare counts Cache API calls and every redirect hop
// against the same quota as fetch, so all of them are counted here.
//
// What it fetches: http(s) at public addresses only (the webhook check, hooks/target.ts), with
// no cookies, referer or credentials of the viewer's (none are forwarded; the request is built
// fresh), at most MAX_BYTES, and only raster images and SVG. An SVG is served with a sandboxing
// CSP, as raw files are, so opened directly it runs nothing; inside an <img> it never does.
// Anything refused is answered with a small placeholder image and the status that says why.

import { budgetOf } from "./budget";
import { internalSecret } from "./ci/dispatchtoken";
import type { Env } from "./env";
import { b64url, unb64url } from "./auth/jobtoken";
import { targetRefusal } from "./hooks/target";

export const PROXY_PREFIX = "/-/img/";
const LABEL = "githost/image-proxy/v1";
/** The image and at most two redirects. */
export const MAX_HOPS = 3;
/** GitHub's Camo caps at 5 MB. */
export const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
/** How long an image is kept at the edge and in browsers: the upstream's max-age, within these. */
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

const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

/** k = HMAC-SHA-256(secret, LABEL), as an HMAC key; the engine derives the same. */
function proxyKey(secret: string): Promise<CryptoKey> {
  let p = keys.get(secret);
  if (p === undefined) {
    p = crypto.subtle
      .importKey(
        "raw",
        enc.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )
      .then((k) => crypto.subtle.sign("HMAC", k, enc.encode(LABEL)))
      .then((raw) =>
        crypto.subtle.importKey(
          "raw",
          raw,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        ),
      );
    keys.set(secret, p);
  }
  return p;
}

/** The signed proxy path for `url` (the engine mints these; tests and tools use this). */
export async function proxyPath(secret: string, url: string): Promise<string> {
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", await proxyKey(secret), enc.encode(url)),
  ).slice(0, 16);
  return `${PROXY_PREFIX}${b64url(mac)}/${b64url(enc.encode(url))}`;
}

/** Constant-time comparison of two byte strings. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return d === 0;
}

/** The URL a proxy path names, when its MAC is good; undefined otherwise. */
async function verified(
  secret: string,
  path: string,
): Promise<string | undefined> {
  const m = /^\/-\/img\/([A-Za-z0-9_-]{22})\/([A-Za-z0-9_-]{1,8192})$/.exec(
    path,
  );
  if (m === null) return undefined;
  const [, macText, urlText] = m;
  if (macText === undefined || urlText === undefined) return undefined;
  const urlBytes = unb64url(urlText);
  const mac = unb64url(macText);
  if (urlBytes === undefined || mac === undefined) return undefined;
  const want = new Uint8Array(
    await crypto.subtle.sign("HMAC", await proxyKey(secret), urlBytes),
  ).slice(0, 16);
  if (!same(mac, want)) return undefined;
  return new TextDecoder().decode(urlBytes);
}

/** Why an image wasn't served: the status and the placeholder's words. */
interface Refusal {
  status: number;
  why: string;
}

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

/** On every response: nothing here runs, is sniffed, or is embedded by other sites. */
const SAFE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
};

/** max-age from the upstream's Cache-Control, held between MIN_AGE_S and MAX_AGE_S. */
function ageOf(cc: string | null): number {
  if (cc === null) return DEFAULT_AGE_S;
  if (/(^|,)\s*(no-store|no-cache|private)\s*(,|$)/i.test(cc)) return MIN_AGE_S;
  const m = /(^|,)\s*(?:s-maxage|max-age)\s*=\s*(\d+)/i.exec(cc);
  const n = m?.[2] === undefined ? DEFAULT_AGE_S : Number(m[2]);
  return Math.min(MAX_AGE_S, Math.max(MIN_AGE_S, n));
}

/** The upstream fetch, a seam for tests that count its calls (default: the global fetch). */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The image at `url`, as bytes and headers, or why not. Makes at most MAX_HOPS fetches. */
async function fetchImage(
  env: Env,
  start: string,
  send: Fetcher,
): Promise<{ body: Uint8Array; type: string; age: number } | Refusal> {
  let url = start;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return { status: 400, why: "not a URL" };
    }
    if (
      targetRefusal(target, env.IMAGE_PROXY_PRIVATE_TARGETS === "allow") !==
      null
    )
      return { status: 403, why: "not a public address" };
    let res: Response;
    try {
      res = await send(target.href, {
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
): Promise<Uint8Array | undefined> {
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

/**
 * `GET|HEAD /-/img/<mac>/<url>`. `send` is the upstream fetch (the global one in production; a
 * fixture in tests), `keep` holds the cache put past the response (ctx.waitUntil), or hands it
 * back to be awaited where there's no ctx.
 */
export async function imageProxy(
  req: Request,
  env: Env,
  url: URL,
  keep: (p: Promise<unknown>) => Promise<unknown> | null,
  send: Fetcher = (u, init) => fetch(u, init),
): Promise<Response> {
  const head = req.method === "HEAD";
  if (req.method !== "GET" && !head)
    return new Response("method not allowed\n", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  const secret = internalSecret(env);
  const target =
    secret === undefined ? undefined : await verified(secret, url.pathname);
  if (target === undefined)
    return placeholder({ status: 403, why: "not a signed image URL" }, head);
  // The cache key is the signed path alone: one entry per image, whatever the query or headers.
  const key = new Request(new URL(url.pathname, url.origin).href, {
    method: "GET",
  });
  const cache = caches.default;
  const budget = budgetOf(env);
  budget?.spend("cache match");
  const hit = await cache.match(key);
  if (hit !== undefined) return head ? new Response(null, hit) : hit;
  const got = await fetchImage(env, target, send);
  if ("why" in got) return placeholder(got, head);
  const headers = {
    ...SAFE_HEADERS,
    "content-type": got.type,
    "content-length": String(got.body.byteLength),
    "cache-control": `public, max-age=${got.age}`,
  };
  budget?.spend("cache put");
  const put = keep(cache.put(key, new Response(got.body, { headers })));
  if (put !== null) await put;
  return new Response(head ? null : got.body, { headers });
}
