// How a reader asked to see a diff (githost/githost#294): with whitespace changes hidden or shown,
// on a pull request's files, a commit and a comparison.
//
// The address says it, with GitHub's own names, so a link copied from GitHub works here and two
// people sent the same link see the same diff: `?w=1` hides whitespace, `?w=0` shows it. What a
// page draws follows its address alone, never a cookie, because a stranger's page is kept and
// served by its address (lib/stranger-pages.ts). An address without `w` is the reader's remembered
// choice: when that's to hide, the page sends them on to `?w=1` (a redirect, which is never kept).
// The choice is remembered when the reader makes it, with the page's own switch (DiffOptions.astro,
// posting to /-/diff-view); following someone's link with `?w=1` doesn't change it.

/** What a file whose only change was whitespace says with whitespace hidden: it's still listed. */
export const WHITESPACE_ONLY = "Only whitespace changed in this file.";

/** The cookie that remembers a reader's choice: "1" to hide whitespace. */
export const DIFF_WS_COOKIE = "githost_diff_w";

/** How long a choice is remembered: a year, as the other choices a reader makes. */
export const DIFF_WS_MAX_AGE = 60 * 60 * 24 * 365;

export interface DiffView {
  /** Whitespace changes are hidden. */
  hidden: boolean;
  /** Where to send the reader instead: their remembered choice, for an address that didn't say. */
  redirect: string | null;
}

/** The view `url` asks for, with `remembered` (the cookie's value) where the address doesn't say. */
export function diffView(url: URL, remembered: string | undefined): DiffView {
  const w = url.searchParams.get("w");
  if (w === "1") return { hidden: true, redirect: null };
  if (w !== null || remembered !== "1")
    return { hidden: false, redirect: null };
  return {
    hidden: true,
    redirect: withWhitespace(url.pathname + url.search + url.hash, true),
  };
}

/**
 * `href` (a path, with any query and fragment) saying `hidden`: `w=1` when hidden, and without `w`
 * when shown, so an ordinary link stays the address it always was.
 */
export function withWhitespace(href: string, hidden: boolean): string {
  const hash = href.indexOf("#");
  const [base, fragment] =
    hash < 0 ? [href, ""] : [href.slice(0, hash), href.slice(hash)];
  const q = base.indexOf("?");
  const [path, query] =
    q < 0 ? [base, ""] : [base.slice(0, q), base.slice(q + 1)];
  const params = new URLSearchParams(query);
  params.delete("w");
  if (hidden) params.set("w", "1");
  const s = params.toString();
  return `${path}${s === "" ? "" : `?${s}`}${fragment}`;
}

/**
 * Where the switch sends the reader back to: `back` if it's a path on this site, else the home page,
 * saying the choice just made. Shown is the plain address: the cookie set beside this redirect
 * says shown, so the remembered choice agrees.
 */
export function chosenBack(back: string | null, hidden: boolean): string {
  const safe =
    back !== null &&
    back.startsWith("/") &&
    !back.startsWith("//") &&
    !back.startsWith("/\\")
      ? back
      : "/";
  return withWhitespace(safe, hidden);
}
