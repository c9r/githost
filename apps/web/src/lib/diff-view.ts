// How a reader asked to see a diff (githost/githost#294), on a pull request's files, a commit and a
// comparison: with whitespace changes hidden or shown, and split (old beside new) or unified.
//
// The address says it, with GitHub's own names, so a link copied from GitHub works here and two
// people sent the same link see the same diff: `?w=1` hides whitespace and `?w=0` shows it;
// `?diff=split` sets old beside new and `?diff=unified` one under the other. What a page draws
// follows its address alone, never a cookie, because a stranger's page is kept and served by its
// address (lib/stranger-pages.ts). What an address leaves unsaid is the reader's remembered choice:
// when that isn't the plain view, the page sends them on to an address that says it (a redirect,
// which is never kept). A choice is remembered when the reader makes it, with the page's own
// switches (DiffOptions.astro, posting to /-/diff-view); following someone's link doesn't change it.

/** What a file whose only change was whitespace says with whitespace hidden: it's still listed. */
export const WHITESPACE_ONLY = "Only whitespace changed in this file.";

/** The cookies that remember a reader's choices: "1" to hide whitespace, "1" for split. */
export const DIFF_WS_COOKIE = "githost_diff_w";
export const DIFF_SPLIT_COOKIE = "githost_diff_split";

/** How long a choice is remembered: a year, as the other choices a reader makes. */
export const DIFF_WS_MAX_AGE = 60 * 60 * 24 * 365;

/** The two choices. */
export interface DiffChoice {
  /** Whitespace changes are hidden. */
  hidden: boolean;
  /** Old beside new, rather than one under the other. */
  split: boolean;
}

export interface DiffView extends DiffChoice {
  /** Where to send the reader instead: their remembered choices, for an address that didn't say. */
  redirect: string | null;
}

/** The view `url` asks for, with `remembered` (a cookie's value by name) where the address doesn't say. */
export function diffView(
  url: URL,
  remembered: (cookie: string) => string | undefined,
): DiffView {
  const w = url.searchParams.get("w");
  const diff = url.searchParams.get("diff");
  const hidden = w === null ? remembered(DIFF_WS_COOKIE) === "1" : w === "1";
  const split =
    diff === "split" || diff === "unified"
      ? diff === "split"
      : remembered(DIFF_SPLIT_COOKIE) === "1";
  // Only what the address left unsaid can send the reader on, and only to a view that isn't plain;
  // what it did say stays as it said it.
  const add = new URLSearchParams(url.search);
  if (w === null && hidden) add.set("w", "1");
  if (diff !== "split" && diff !== "unified" && split) add.set("diff", "split");
  const onward = add.toString() !== new URLSearchParams(url.search).toString();
  return {
    hidden,
    split,
    redirect: onward ? `${url.pathname}?${add.toString()}${url.hash}` : null,
  };
}

/**
 * `href` (a path, with any query and fragment) saying `choice`: `w=1` when hidden and `diff=split`
 * when split, and neither for the plain view, so an ordinary link stays the address it always was.
 */
export function withView(href: string, choice: DiffChoice): string {
  const hash = href.indexOf("#");
  const [base, fragment] =
    hash < 0 ? [href, ""] : [href.slice(0, hash), href.slice(hash)];
  const q = base.indexOf("?");
  const [path, query] =
    q < 0 ? [base, ""] : [base.slice(0, q), base.slice(q + 1)];
  const params = new URLSearchParams(query);
  params.delete("w");
  params.delete("diff");
  if (choice.hidden) params.set("w", "1");
  if (choice.split) params.set("diff", "split");
  const s = params.toString();
  return `${path}${s === "" ? "" : `?${s}`}${fragment}`;
}

/**
 * Where the switches send the reader back to: `back` if it's a path on this site, else the home
 * page, saying the choices just made. The plain view is the plain address: the cookies set beside
 * this redirect say so, so the remembered choices agree.
 */
export function chosenBack(back: string | null, choice: DiffChoice): string {
  const safe =
    back !== null &&
    back.startsWith("/") &&
    !back.startsWith("//") &&
    !back.startsWith("/\\")
      ? back
      : "/";
  return withView(safe, choice);
}
