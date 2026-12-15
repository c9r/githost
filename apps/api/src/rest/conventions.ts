// What every /api/v3 answer has in common (docs/api/v3.md, "Conventions" and "Conditional
// requests"), given once on the way out so that no route can forget it: a JSON read's ETag and its
// 304, HEAD answered as its GET without the body, a 405's `Allow`, an error's `documentation_url`
// and `status`, and how often to poll the feeds. No I/O beyond reading the answer's own body.
import { API_ROUTES } from "../routes.ts";
import {
  CACHE_HEADERS,
  etagOf,
  notModified,
  notModifiedResponse,
} from "./rest-http.ts";

const PREFIX = "/api/v3/";

/** Seconds between two polls of a feed, as GitHub's X-Poll-Interval says it. */
const POLL_SECONDS = 60;

/** The feeds a client polls: the inbox, a repository's part of it, and its events. */
const FEED =
  /^\/api\/v3\/(?:notifications|repos\/[^/]+\/[^/]+\/(?:notifications|events))$/;

/** Archives answer HEAD themselves, without asking the engine for the bytes (code-ops.ts). */
const ARCHIVE = /^\/api\/v3\/repos\/[^/]+\/[^/]+\/(?:tarball|zipball)(?:\/|$)/;

const isV3 = (url: URL): boolean => url.pathname.startsWith(PREFIX);

/** A HEAD under /api/v3 as the GET it describes; any other request is itself. */
function asRead(request: Request, url: URL): Request {
  return request.method === "HEAD" && isV3(url) && !ARCHIVE.test(url.pathname)
    ? new Request(request, { method: "GET" })
    : request;
}

/** Whether `path` is one of `pattern`'s: `:x` is one segment, `*x` the rest. */
function matches(pattern: readonly string[], path: readonly string[]): boolean {
  for (const [i, p] of pattern.entries()) {
    if (p.startsWith("*")) return path.length > i;
    const at = path[i];
    if (p.startsWith(":") ? at === undefined || at === "" : p !== at)
      return false;
  }
  return pattern.length === path.length;
}

/** The methods the route table has for a path, HEAD wherever there's GET. */
function allowedAt(pathname: string): readonly string[] {
  const path = pathname.replace(/\/$/, "").split("/");
  const found = new Set<string>();
  for (const route of API_ROUTES)
    if (matches(route.path.split("/"), path)) {
      found.add(route.method);
      if (route.method === "GET") found.add("HEAD");
    }
  return [...found].sort();
}

const isJson = (response: Response): boolean =>
  (response.headers.get("content-type") ?? "").includes("json");

/** `response` with this body and these headers besides its own. */
function rewritten(
  response: Response,
  body: string,
  extra: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** An error in GitHub's shape: where it's documented and its status, unless it says its own. */
async function asError(
  pathname: string,
  origin: string,
  response: Response,
): Promise<Response> {
  const text = await response.text();
  const body: unknown = JSON.parse(text);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return rewritten(response, text, {});
  // A merge refused is a 405 too, but there the method is right: only a wrong one has `Allow`.
  const wrongMethod =
    response.status === 405 && Reflect.get(body, "type") === "method";
  const allow = wrongMethod ? allowedAt(pathname) : [];
  return rewritten(
    response,
    JSON.stringify({
      ...body,
      ...("documentation_url" in body
        ? {}
        : { documentation_url: origin + "/docs/api/v3" }),
      ...("status" in body ? {} : { status: String(response.status) }),
    }),
    allow.length === 0 ? {} : { Allow: allow.join(", ") },
  );
}

/** The first 128 bits of the text's SHA-256, base64url: 22 characters. */
async function digestOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return btoa(String.fromCharCode(...new Uint8Array(hash, 0, 16)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** A 304 to this answer: its tag, and the Link a client following pages still needs. */
function unchanged(response: Response, etag: string): Response {
  const out = notModifiedResponse(etag);
  for (const name of ["Link", "X-Poll-Interval"]) {
    const value = response.headers.get(name);
    if (value !== null) out.headers.set(name, value);
  }
  return out;
}

/**
 * A 200 to a GET, with its ETag: the route's own (a version, an object id), or the body's digest for
 * JSON. A request that names it already is answered 304. It's the body this caller would get, so a
 * tag says nothing about anyone else's.
 */
async function asAnswer(
  request: Request,
  pathname: string,
  response: Response,
): Promise<Response> {
  const own = response.headers.get("ETag");
  if (own !== null) {
    if (!notModified(request, own.replace(/^W\//, ""))) return response;
    await response.body?.cancel();
    return unchanged(response, own);
  }
  if (!isJson(response)) return response;
  const text = await response.text();
  const tag = etagOf(await digestOf(text));
  const tagged = rewritten(response, text, {
    ETag: "W/" + tag,
    // An answer that says how it's kept (a secret's, a log's) keeps saying it.
    ...(response.headers.has("Cache-Control") ? {} : CACHE_HEADERS),
    ...(FEED.test(pathname) ? { "X-Poll-Interval": String(POLL_SECONDS) } : {}),
  });
  return notModified(request, tag) ? unchanged(tagged, "W/" + tag) : tagged;
}

/** `response` to `request` (asRead's, so a HEAD is a GET here) as /api/v3 answers it. */
async function conventional(
  request: Request,
  url: URL,
  response: Response,
): Promise<Response> {
  if (!isV3(url)) return response;
  if (response.status >= 400)
    return isJson(response)
      ? await asError(url.pathname, url.origin, response)
      : response;
  return request.method === "GET" && response.status === 200
    ? await asAnswer(request, url.pathname, response)
    : response;
}

/** What a HEAD is sent of its GET's answer: everything but the body. */
async function withoutBody(response: Response): Promise<Response> {
  await response.body?.cancel();
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export { allowedAt, asRead, conventional, withoutBody };
