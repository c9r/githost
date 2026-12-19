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

/**
 * Why a posted form changes nothing: it came without a field it sets (`fields`, by name, each with its
 * words), which would otherwise read as cleared. A field sent empty is there, and clears. Null when
 * they're all there. A checkbox can't be told this way: off, it isn't sent.
 */
export function unsent(
  form: FormData,
  fields: Readonly<Record<string, string>>,
): string | null {
  const gone = Object.entries(fields)
    .filter(([name]) => typeof form.get(name) !== "string")
    .map(([, words]) => words);
  return gone.length === 0
    ? null
    : `That form had no ${gone.join(" or ")}, so nothing changed.`;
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
// One per person: being caught up is the person's, not a page's (design-head, program#392).
export const FEED_MARK = "caught-up";
