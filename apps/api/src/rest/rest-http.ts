// REST v3's HTTP (program design/api.md, "GitHub's shapes, pagination and headers live only in
// api"): a page request read from `?cursor=&per_page=`, a page answered with GitHub's Link header,
// an answer's ETag and If-None-Match, a renamed repository's 301. @githost/rest answers values
// and opaque cursors; only this module turns them into URLs and headers.
import { HttpError } from "@githost/lib/http-error";
import { MAX_LIMIT, type Page, type PageQuery } from "@githost/rest/page";

/** GitHub's media type, on every answer. */
const MEDIA_TYPE = "github.v3; format=json";

/**
 * What a conditional answer carries, as main's: caching stays private to the caller who was
 * authorized, so no shared cache replays one caller's private issue to another.
 */
const CACHE_HEADERS = {
  "Cache-Control": "private, max-age=60, s-maxage=60",
  Vary: "Accept, Authorization, Cookie",
};

function headers(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "X-GitHub-Media-Type": MEDIA_TYPE,
    ...extra,
  });
}

/** A JSON answer with GitHub's headers. */
function json(
  body: unknown,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: headers(extra),
  });
}

/**
 * The page a request asks: `cursor` (a page's own Link gives it) and `per_page`. GitHub's `page`
 * numbers aren't kept: every list here is keyset-paged, so a page number would mean a scan. A
 * `page` other than 1 is refused rather than answered as the first.
 */
function pageQueryOf(url: URL): PageQuery {
  const p = url.searchParams;
  const page = p.get("page");
  if (page !== null && page !== "1")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "page numbers aren't supported: follow the Link header's next",
    });
  const perPage = p.get("per_page");
  const limit = perPage === null ? undefined : Number(perPage);
  if (limit !== undefined && !Number.isInteger(limit))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "per_page must be a whole number",
    });
  const cursor = p.get("cursor") ?? undefined;
  // GitHub answers a larger per_page with its most, 100, rather than refusing it.
  return {
    cursor,
    limit: limit === undefined ? undefined : Math.min(limit, MAX_LIMIT),
  };
}

/** The URL of the page after this one: the request's own, its cursor replaced. */
function nextUrl(origin: string, url: URL, next: string): string {
  const u = new URL(url.pathname + url.search, origin);
  u.searchParams.delete("page");
  u.searchParams.set("cursor", next);
  return u.toString();
}

/**
 * A page as GitHub answers a list: the items, and `Link: <…>; rel="next"` unless it's the last. What
 * the caller's token or grant kept out of it is in `X-Githost-Withheld`, as the body is a bare list.
 */
function pageResponse<T>(origin: string, url: URL, page: Page<T>): Response {
  const response = linkedResponse(origin, url, page.items, page.next);
  if (page.withheld !== undefined && page.withheld.length > 0)
    response.headers.set("X-Githost-Withheld", page.withheld.join(", "));
  return response;
}

/**
 * A page in an envelope, as GitHub answers some lists (`{total_count, check_runs}`): the body, and
 * `Link: <…>; rel="next"` when `next` names a page after it.
 */
function linkedResponse(
  origin: string,
  url: URL,
  body: unknown,
  next: string | null,
): Response {
  return json(
    body,
    200,
    next === null
      ? {}
      : { Link: "<" + nextUrl(origin, url, next) + '>; rel="next"' },
  );
}

/** Whether If-None-Match names this ETag (or `*`). */
function notModified(request: Request, etag: string): boolean {
  const asked = request.headers.get("if-none-match");
  if (asked === null) return false;
  return asked
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag.replace(/^W\//, ""));
}

/** A weak ETag for a body: the first 22 characters of its SHA-256 in base64url, as main's. */
async function weakTag(body: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const text = btoa(String.fromCharCode(...digest.subarray(0, 17)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return 'W/"' + text.slice(0, 22) + '"';
}

/**
 * A GET's 200 JSON answer under /api/v3 with a weak ETag over its body, or 304 without one when
 * If-None-Match names it, so polling any route costs its caller nothing while nothing changes.
 * The tag is the body's, never a version's: a role or a label's name changes what's answered
 * without changing the repository's version or the issue's updated_at. It runs on the finished
 * answer, after authorization and what a stranger may not read, and makes no subrequest. Only
 * json()'s own answers: a stream (an asset that happens to be JSON) is never held whole.
 */
async function tagged(
  request: Request,
  url: URL,
  response: Response,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    response.status !== 200 ||
    !url.pathname.startsWith("/api/v3/") ||
    response.headers.get("X-GitHub-Media-Type") !== MEDIA_TYPE ||
    response.headers.has("ETag") ||
    !(response.headers.get("Content-Type") ?? "").startsWith("application/json")
  )
    return response;
  const body = await response.arrayBuffer();
  const etag = await weakTag(body);
  const out = new Headers(response.headers);
  for (const [name, value] of Object.entries({ ETag: etag, ...CACHE_HEADERS }))
    out.set(name, value);
  if (!notModified(request, etag))
    return new Response(body, { status: 200, headers: out });
  // The Link stays, so a client paging from its cache still finds the next page.
  out.delete("Content-Type");
  return new Response(null, { status: 304, headers: out });
}

/** A renamed or moved repository, as GitHub answers it: 301 to its id's URL. */
function movedResponse(url: string): Response {
  return json(
    {
      message: "Moved Permanently",
      url,
      documentation_url:
        "https://docs.github.com/rest/guides/best-practices-for-using-the-rest-api#follow-redirects",
    },
    301,
    { Location: url },
  );
}

/**
 * At most this many bytes a REST request body, as main's CI routes (and repo's ci-http.ts) held
 * theirs: GitHub's largest JSON fields (a check run's summary and text, 65535 characters each)
 * fit, and nothing a REST route reads needs more. Asset uploads and job logs stream apart.
 */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The request's body as text, read as it streams and refused (undefined) past `max` bytes before
 * it's held whole: a declared Content-Length past it is refused unread, and a chunked body is cut
 * off at the first chunk that crosses it.
 */
async function boundedText(
  request: Request,
  max: number,
): Promise<string | undefined> {
  if (Number(request.headers.get("content-length") ?? "0") > max)
    return undefined;
  const body = request.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // A byte stream's chunks are Uint8Array (as repo's ci-http.ts readBody reads them).
    const read: unknown = await reader.read();
    const value: unknown =
      typeof read === "object" && read !== null
        ? Reflect.get(read, "value")
        : undefined;
    if (!(value instanceof Uint8Array)) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A REST body past MAX_BODY_BYTES: 413, in GitHub's error shape. */
function bodyTooLarge(max: number = MAX_BODY_BYTES): HttpError {
  return new HttpError({
    status: 413,
    type: "too-large",
    message: "A request body is at most " + String(max) + " bytes",
  });
}

export {
  MAX_BODY_BYTES,
  bodyTooLarge,
  boundedText,
  json,
  linkedResponse,
  movedResponse,
  notModified,
  tagged,
  pageQueryOf,
  pageResponse,
};
