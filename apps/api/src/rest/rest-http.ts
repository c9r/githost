// REST v3's HTTP (program design/api.md, "GitHub's shapes, pagination and headers live only in
// api"): a page request read from `?cursor=&per_page=`, a page answered with GitHub's Link header,
// a repository's ETag and If-None-Match, a renamed repository's 301. @githost/rest answers values
// and opaque cursors; only this module turns them into URLs and headers.
import { HttpError, type PlanLimit } from "@githost/lib/http-error";
import { leftOut } from "@githost/rest/bodies";
import { MAX_LIMIT, type Page, type PageQuery } from "@githost/rest/page";
import type { BodyMedia } from "@githost/rest/rendered";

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
    ...("ETag" in extra ? CACHE_HEADERS : {}),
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

/** A whole number in the query, or undefined; anything else is refused. */
function wholeNumber(
  p: URLSearchParams,
  name: "page" | "per_page",
): number | undefined {
  const raw = p.get(name);
  if (raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: name + " must be a whole number",
    });
  return n;
}

/**
 * The page a request asks: `cursor` (a page's own Link gives it), or GitHub's `page` number, and
 * `per_page`. The list passes over the pages before a numbered one in the object that owns it, so it
 * costs no more calls, and refuses a number it can't count to (page.ts spanOf, limitOf). A cursor
 * says where its page starts by itself, so a number beside one is left unread.
 */
function pageQueryOf(url: URL): PageQuery {
  const p = url.searchParams;
  // GitHub answers a larger per_page with its most, 100, rather than refusing it.
  const asked = wholeNumber(p, "per_page");
  const limit = asked === undefined ? undefined : Math.min(asked, MAX_LIMIT);
  const cursor = p.get("cursor") ?? undefined;
  return cursor === undefined
    ? { limit, page: wholeNumber(p, "page") }
    : { cursor, limit };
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

/** A strong ETag for a version, as GitHub quotes it. */
const etagOf = (version: string): string => '"' + version + '"';

/** Whether If-None-Match names this ETag (or `*`). */
function notModified(request: Request, etag: string): boolean {
  const asked = request.headers.get("if-none-match");
  if (asked === null) return false;
  return asked
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === "*" || t === etag);
}

/**
 * GitHub's media type as `Accept` names it, `application/vnd.github[.v3][.<param>]+json`: its
 * param (`html`, `full`, a preview's name), or undefined for none. The first one named wins.
 */
function mediaParamOf(request: Request): string | undefined {
  const m =
    /application\/vnd\.github(?:\.v3)?(?:\.([a-z0-9][a-z0-9-]*))?\+json/i.exec(
      request.headers.get("accept") ?? "",
    );
  const param = m?.[1]?.toLowerCase();
  return param === undefined || param === "v3" ? undefined : param;
}

/** Which forms of each Markdown body the caller's `Accept` asks for (GitHub's raw, text, html, full). */
function bodyMediaOf(request: Request): BodyMedia {
  const param = mediaParamOf(request);
  return param === "text" || param === "html" || param === "full"
    ? param
    : "raw";
}

/**
 * GitHub's X-GitHub-Media-Type for `request`: `github.v3; format=json`, with the param it asked
 * for when it named one (`github.v3; param=html; format=json`).
 */
function mediaTypeFor(request: Request): string {
  const param = mediaParamOf(request);
  // A preview is read as a version, as GitHub reads it: `github.mercy-preview; format=json`.
  if (param?.endsWith("-preview") === true)
    return "github." + param + "; format=json";
  return param === undefined
    ? MEDIA_TYPE
    : "github.v3; param=" + param + "; format=json";
}

/** A cached representation still current: 304, no body. */
function notModifiedResponse(etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      "X-GitHub-Media-Type": MEDIA_TYPE,
      ...CACHE_HEADERS,
    },
  });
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
 * What a plan's limit refused (docs/api/billing.md): the sentence, `hint` the page where the plan is
 * raised, and `plan_limit` the same numbers for a program.
 */
function planLimitResponse(
  error: HttpError,
  limit: PlanLimit,
  origin: string,
): Response {
  return json(
    {
      message: error.message,
      type: error.type,
      code: limit.code,
      hint: limit.page,
      plan_limit: {
        code: limit.code,
        account: limit.account,
        plan: limit.plan,
        used: limit.used,
        included: limit.included,
        refused_at: limit.refusedAt,
      },
      documentation_url: origin + "/docs/api/billing",
    },
    error.status,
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

/** The most names x-githost-not-told carries: a header has little room. */
const MAX_NOT_TOLD = 50;

/**
 * `res` with who its write's texts name and don't tell (bodies.ts leftOut), as `x-githost-not-told`:
 * logins, comma-separated. The write went ahead either way. A draft review tells no one yet.
 */
function tellingLeftOut(
  res: Response,
  full: string,
  texts: readonly unknown[],
): Response {
  const names = leftOut(
    texts.map((t) => (typeof t === "string" ? t : undefined)),
    full,
  );
  if (names.length > 0)
    res.headers.set(
      "x-githost-not-told",
      names.slice(0, MAX_NOT_TOLD).join(", "),
    );
  return res;
}

export {
  CACHE_HEADERS,
  tellingLeftOut,
  bodyMediaOf,
  mediaTypeFor,
  MAX_BODY_BYTES,
  bodyTooLarge,
  boundedText,
  etagOf,
  json,
  linkedResponse,
  movedResponse,
  notModified,
  notModifiedResponse,
  pageQueryOf,
  pageResponse,
  planLimitResponse,
};
