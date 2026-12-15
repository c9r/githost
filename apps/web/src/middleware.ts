import { defineMiddleware } from "astro:middleware";
import { BUDGET, Budget } from "./lib/budget";
import { ApiError, api } from "./lib/api";
import { BOOKMARK_COOKIE, Bookmarks } from "./lib/bookmark";
import { movedTo } from "./lib/docs/sections";
import { TOP_LEVEL } from "./lib/nav";
import { imageProxy } from "./lib/image-proxy/serve";
import {
  PROXY_PREFIX,
  imageMarkerSigner,
  importImageProxyRing,
} from "./lib/image-proxy/sign";

export const SESSION_COOKIE = "githost_session";
/** Over https, the session cookie's name (gateway src/auth/credentials.ts): Secure, Path=/, no Domain. */
export const HOST_SESSION_COOKIE = "__Host-githost_session";
export const sessionCookieName = (https: boolean) =>
  https ? HOST_SESSION_COOKIE : SESSION_COOKIE;
/** Forget the session cookie, under either name. */
export function deleteSessionCookie(
  cookies: {
    delete(name: string, o: { path: string; secure?: boolean }): void;
  },
  https: boolean,
): void {
  cookies.delete(SESSION_COOKIE, { path: "/" });
  if (https) cookies.delete(HOST_SESSION_COOKIE, { path: "/", secure: true });
}
// The sign-in pages, including a new person choosing a username and the first-admin claim, and the
// status pages a page rewrites to (a signed-out page of a private repository renders /404).
const PUBLIC = new Set([
  "/404",
  "/429",
  "/500",
  "/signin",
  "/signin/username",
  "/signin/refused",
  "/signin/claim",
  "/signin/link",
]);

/** First path segments that are pages of their own, never an owner (lib/nav.ts). */
const TOP = new Set<string>(TOP_LEVEL);
/** A repository's pages that stay behind sign-in: its people, its invitations and its settings.
 * Its search reads: scoped to one public repository it costs what its other pages do (the gateway
 * answers a stranger only when every repo: is public, under the same per-address limit). */
const SIGNED_IN_REPO_PAGES = new Set(["people", "invitations", "settings"]);

/**
 * Whether a signed-out request may go on to the page: a GET or HEAD of a repository's page,
 * /<owner>/<repo>/…, but its people, invitations and settings. The page itself then asks
 * the gateway, which serves a public repository to anyone and answers for a private one exactly
 * as for one that doesn't exist (lib/page.ts renders the not-found page).
 */
export function repositoryRead(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const [, owner, repo, page] =
    /^\/([^/]+)\/([^/]+)(?:\/([^/]*))?/.exec(path) ?? [];
  if (owner === undefined || repo === undefined || TOP.has(owner)) return false;
  // A login starts with a letter or digit: /_server-islands/… (the docs' header) and /_astro/… aren't
  // anyone's repositories.
  if (!/^[a-z0-9]/i.test(owner)) return false;
  return page === undefined || !SIGNED_IN_REPO_PAGES.has(page);
}

/**
 * How long the edge cache serves a stranger's copy of a public repository's page (seconds): also
 * how long a repository just made private can still be read by strangers from it (docs/api/
 * rate-limits.md "Pages of the web UI"). Seconds, never more.
 */
export const STRANGER_TTL_S = 5;
/** The edge cache strangers' pages go in (a named cache: opening it is local, no subrequest). */
const STRANGER_CACHE = "strangers";

/** The Worker's bindings, loaded on use: prerendering in Node (/docs) loads this module too. */
const workerEnv = async () => (await import("cloudflare:workers")).env;

/**
 * `res` with the renderer's image markers signed as it streams (lib/image-proxy/sign.ts), when it's
 * HTML or JSON: pages, and the islands' reads, which carry rendered Markdown. Signing at serve
 * time keeps every cache of rendered HTML free of MACs, so no cached copy outlives its URLs.
 */
async function signImages(res: Response): Promise<Response> {
  const type = res.headers.get("content-type") ?? "";
  if (res.body === null || !/^(text\/html|application\/json)/.test(type))
    return res;
  const ring = await importImageProxyRing((await workerEnv()).IMAGE_PROXY_KEYS);
  if (ring.length === 0) return res;
  const body = res.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(imageMarkerSigner(ring, Date.now()))
    .pipeThrough(new TextEncoderStream());
  const out = new Response(body, res);
  out.headers.delete("content-length");
  return out;
}

/** A 429's `retry_after`, in seconds: 60 when it's missing, zero or not a number. */
function retryAfter(v: unknown): number {
  const n = Number(v);
  return Number.isNaN(n) || n === 0 ? 60 : n;
}

export const onRequest = defineMiddleware(async (ctx, next) => {
  // An outside image from rendered Markdown (lib/image-proxy/serve.ts): no session, no page view,
  // its own few subrequests, and nothing of the viewer's goes out with it.
  if (ctx.url.pathname.startsWith(PROXY_PREFIX)) {
    const env = await workerEnv();
    const budget = new Budget(BUDGET, true);
    budget.label = "UI /-/img/";
    const { waitUntil } = await import("cloudflare:workers");
    const res = await imageProxy(ctx.request.method, ctx.url.pathname, {
      ring: await importImageProxyRing(env.IMAGE_PROXY_KEYS),
      store: env.assets,
      send: (u, init) => fetch(u, init),
      now: Date.now(),
      spend: (what) => budget.spend(what),
      keep: (p) => waitUntil(p),
    });
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  const session =
    ctx.cookies.get(HOST_SESSION_COOKIE)?.value ??
    ctx.cookies.get(SESSION_COOKIE)?.value ??
    null;
  ctx.locals.session = session;
  // Charter: a small, fixed number of subrequests per invocation. Every page's API calls count
  // here, and past the budget the page fails (in every mode: no UI page needs more).
  const budget = new Budget(BUDGET, true);
  budget.label = `UI ${ctx.url.pathname}`;
  // Read-your-writes across a redirect: the browser's bookmark goes on every API call, and a
  // render that wrote hands the new one back (lib/bookmark.ts).
  const bookmarks = new Bookmarks(
    ctx.cookies.get(BOOKMARK_COOKIE)?.value ?? null,
  );
  ctx.locals.api = api(session, budget, bookmarks);
  ctx.locals.me = null;
  const path = ctx.url.pathname;
  // The documentation is public and the same for everyone: no API call, so a docs page makes no
  // subrequests (most are prerendered; /docs/search renders here).
  // (Prerendering asks for /docs as /docs.html.)
  const docs = /^\/docs(?:$|\/|\.html$)/.test(path);
  // The changelog, likewise: prerendered for everyone, with its pictures beside it as static assets.
  const changelog = /^\/changelog(?:$|\/|\.html$)/.test(path);
  // The docs' header, a server island (components/docs/DocsHeader.astro): signed in, who and the
  // unread count, as on any page; signed out, the reader's header, not a redirect.
  const readerHeader = path === "/_server-islands/DocsHeader";
  const isPublic =
    docs ||
    changelog ||
    PUBLIC.has(path) ||
    path.startsWith("/_astro/") ||
    path.startsWith("/brand/") ||
    /^\/(favicon[^/]*|icon-[^/]*|app-icon-[^/]*|manifest\.webmanifest)$/.test(
      path,
    );

  ctx.locals.unread = null;
  // A page that rewrites to /404 (a repository you can't see, a page that isn't there) keeps its
  // header: signed in, the 404 knows who you are, so it doesn't read as signed out. Only /404: on
  // /429 or /500 asking who you are could fail the same way again.
  if (session !== null && (!isPublic || path === "/404")) {
    // Who's signed in, and their unread count for the header's dot, in parallel. A missing or
    // failing count only means no dot.
    const [me, unread] = await Promise.allSettled([
      ctx.locals.api.me(
        ctx.request.method === "GET" || ctx.request.method === "HEAD",
      ),
      ctx.locals.api.unreadCount(),
    ]);
    if (me.status === "fulfilled") ctx.locals.me = me.value;
    else {
      const e: unknown = me.reason;
      // Too many pages in a short time (the gateway's page-view limit): GitHub-style 429, in HTML.
      if (e instanceof ApiError && e.status === 429) {
        ctx.locals.retryAfter = retryAfter(e.body.retry_after);
        ctx.locals.retryPath = path + ctx.url.search;
        const res = await next("/429");
        res.headers.set("x-githost-web-subrequests", String(budget.used));
        return res;
      }
      if (!(e instanceof ApiError && e.status === 401)) throw e;
      deleteSessionCookie(ctx.cookies, ctx.url.protocol === "https:");
    }
    // An empty answer parses as null (lib/api.ts), whatever the call's type says.
    const count: { unread: number } | null =
      unread.status === "fulfilled" ? unread.value : null;
    if (typeof count?.unread === "number") ctx.locals.unread = count.unread;
  }
  // Signed out, a repository's page: the stranger's page-view limit, by the address Cloudflare saw
  // (one call; no viewer, so locals.me stays null and pages leave out what's someone's own).
  const read =
    ctx.locals.me === null &&
    !isPublic &&
    repositoryRead(ctx.request.method, path);
  // A truly anonymous GET of a repository's page may be served from, and fill, the edge cache:
  // keyed by the URL alone, so only requests whose render depends on nothing but the URL may touch
  // it. That means no Authorization and no Cookie header at all, not just no session: a render can
  // read any cookie it's sent (the read-your-writes bookmark does today), and the next cookie
  // someone adds that changes a page must not carry one visitor's page to another through here.
  const cacheable =
    read &&
    ctx.request.method === "GET" &&
    session === null &&
    !ctx.request.headers.has("authorization") &&
    !ctx.request.headers.has("cookie");
  const cacheKey = new Request(ctx.url.origin + path + ctx.url.search);
  if (read) {
    try {
      await ctx.locals.api.anonymousPageView(
        ctx.request.headers.get("cf-connecting-ip"),
      );
    } catch (e) {
      // Only the limit's answer stops the page; a limiter that can't answer lets it through, as the
      // gateway does when its binding fails.
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 429) {
        ctx.locals.retryAfter = retryAfter(e.body.retry_after);
        ctx.locals.retryPath = path + ctx.url.search;
        const res = await next("/429");
        res.headers.set("x-githost-web-subrequests", String(budget.used));
        return res;
      }
    }
    // Charged; a stranger's copy rendered in the last STRANGER_TTL_S seconds answers without
    // reaching the gateway (one cache call). A failing cache is a miss.
    if (cacheable) {
      budget.spend("cache.match");
      const hit = await caches
        .open(STRANGER_CACHE)
        .then((c) => c.match(cacheKey))
        .catch(() => undefined);
      if (hit !== undefined) {
        const out = new Response(hit.body, hit);
        out.headers.set("cache-control", "private, no-store");
        out.headers.set("x-githost-cache", "hit");
        out.headers.set("x-githost-web-subrequests", String(budget.used));
        return out;
      }
    }
    // The header asks whether a stranger can join (AppHeader's "Get started"): start that now, so
    // it's answered by the time the header renders instead of after the page's own calls
    // (signInInfo is memoized per request; the header awaits the same promise).
    ctx.locals.api.signInInfo().catch(() => undefined);
  }
  // Signed out at /: the instance's public front page (pages/-/front.astro, under "-", which no login can be), served at / itself.
  const front =
    ctx.locals.me === null &&
    path === "/" &&
    (ctx.request.method === "GET" || ctx.request.method === "HEAD");
  // Signed out, /search?repo=…: the header's scope, which only redirects to that repository's own
  // search (no call), where the repository's read applies. Unscoped search stays behind sign-in.
  const scopedSearch =
    ctx.locals.me === null &&
    path === "/search" &&
    ctx.url.searchParams.has("repo") &&
    (ctx.request.method === "GET" || ctx.request.method === "HEAD");
  if (
    ctx.locals.me === null &&
    !isPublic &&
    !front &&
    !read &&
    !readerHeader &&
    !scopedSearch
  ) {
    const back = path + ctx.url.search;
    const res = ctx.redirect(
      `/signin${back === "/" ? "" : `?next=${encodeURIComponent(back)}`}`,
      303,
    );
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  // A /docs address that reached the Worker but isn't search: the pages are prerendered static
  // assets, so this is a miss. A docs 404 here, not the [owner]/[repo] route ("docs" is reserved).
  if (docs && !ctx.isPrerendered && !/^\/docs\/search(?:\.json)?$/.test(path)) {
    // A page that moved (lib/docs/sections.ts MOVED): where it went.
    const to = movedTo(path);
    if (to !== undefined) {
      const res = new Response(null, {
        status: 301,
        headers: { location: to },
      });
      res.headers.set("x-githost-web-subrequests", String(budget.used));
      return res;
    }
    ctx.locals.docsMissing = path;
    const res = await next("/-/docs-missing");
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  const rendered = await (front ? next("/-/front") : next());
  // Prerendered pages (the docs, the changelog) are built in Node, hold no rendered Markdown of
  // anyone's, and have no bindings to sign with.
  const res = ctx.isPrerendered ? rendered : await signImages(rendered);
  const set = bookmarks.cookie(ctx.url.protocol === "https:");
  if (set !== null) res.headers.append("set-cookie", set);
  res.headers.set("x-githost-web-subrequests", String(budget.used));
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("referrer-policy", "same-origin");
  res.headers.set("x-frame-options", "DENY");
  if (!res.headers.has("cache-control"))
    res.headers.set("cache-control", "private, no-store");
  // A stranger's 200 page of a repository (public: a private one is a 404 to them) that sets no
  // cookie goes into the edge cache for STRANGER_TTL_S; a 404, a redirect or a cookie never does.
  if (
    cacheable &&
    res.status === 200 &&
    !res.headers.has("set-cookie") &&
    (res.headers.get("content-type") ?? "").startsWith("text/html")
  ) {
    const stored = new Response(res.clone().body, res);
    stored.headers.set(
      "cache-control",
      `public, max-age=0, s-maxage=${STRANGER_TTL_S}`,
    );
    // Counted now, and run after the response so the stranger isn't kept waiting for it.
    budget.spend("cache.put");
    const { waitUntil } = await import("cloudflare:workers");
    waitUntil(
      caches
        .open(STRANGER_CACHE)
        .then((c) => c.put(cacheKey, stored))
        .catch(() => undefined),
    );
    res.headers.set("x-githost-cache", "miss");
    res.headers.set("x-githost-web-subrequests", String(budget.used));
  }
  return res;
});
