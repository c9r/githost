import { defineMiddleware } from "astro:middleware";
import { ApiError, api } from "./lib/api";

export const SESSION_COOKIE = "githost_session";
const PUBLIC = new Set(["/signin"]);

export const onRequest = defineMiddleware(async (ctx, next) => {
  const session = ctx.cookies.get(SESSION_COOKIE)?.value ?? null;
  ctx.locals.session = session;
  ctx.locals.api = api(session);
  ctx.locals.me = null;
  const path = ctx.url.pathname;
  const isPublic = PUBLIC.has(path) || path.startsWith("/_astro/") || path === "/favicon.svg";

  if (session && !isPublic) {
    try {
      ctx.locals.me = await ctx.locals.api.me();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) throw e;
      ctx.cookies.delete(SESSION_COOKIE, { path: "/" });
    }
  }
  if (!ctx.locals.me && !isPublic) {
    const back = path + ctx.url.search;
    return ctx.redirect(`/signin${back === "/" ? "" : `?next=${encodeURIComponent(back)}`}`, 303);
  }
  const res = await next();
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("referrer-policy", "same-origin");
  res.headers.set("x-frame-options", "DENY");
  if (!res.headers.has("cache-control")) res.headers.set("cache-control", "private, no-store");
  return res;
});
