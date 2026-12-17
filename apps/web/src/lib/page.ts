import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api-error";

/**
 * Run API loads; a 404 (or "not visible to you") renders the not-found page. Signed out, a 401 is
 * a repository that is private or doesn't exist (the gateway answers both alike): not found too,
 * as on GitHub, never a hint that it's there.
 */
export async function load<T>(
  Astro: AstroGlobal,
  fn: () => Promise<T>,
): Promise<T | Response> {
  try {
    return await fn();
  } catch (e) {
    // ApiError is the gateway client's; HttpError is the target clients' (lib's), read alike.
    const status =
      e instanceof ApiError || e instanceof HttpError ? e.status : undefined;
    if (status === 404) return Astro.rewrite("/404");
    if (status === 401)
      return Astro.locals.me === null
        ? Astro.rewrite("/404")
        : Astro.redirect("/signin", 303);
    throw e;
  }
}

/** The result of a form POST, carried across the redirect in the query string. */
export function flash(url: URL): { kind: "ok" | "bad"; text: string } | null {
  const ok = url.searchParams.get("done");
  const bad = url.searchParams.get("failed");
  if (bad !== null && bad !== "") return { kind: "bad", text: bad };
  if (ok !== null && ok !== "") return { kind: "ok", text: ok };
  return null;
}

/** The Overview's read marker (PUT /api/v3/user/marks/{thing}): where the person has caught up to
 *  in the feed, kept server-side so a phone and a laptop share it, as the Record home's does. */
// One per person, Home's and every repository's Standing alike: being caught up is the person's, not
// a page's (design-head, program#392). It isn't notifications' `last_read_at` (GitHub's "Mark all as
// read"), though it's close: that mark reads every thread, so catching up on Home would also clear
// the review requests and mentions still waiting in Notifications, which stay until acted on. Being
// caught up on what happened isn't having answered what was asked (feeds, 2026-12-17).
export const FEED_MARK = "caught-up";
