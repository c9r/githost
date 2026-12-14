// Text cut to fit a field, marked so a reader can tell (issue limits-text-cut-unmarked): what's
// shown past a limit ends in "…", never stops mid-sentence as if that were all.

/** The mark a cut text ends in. */
export const CUT = "…";

/**
 * `s` when it's at most `max` characters; else its first `max - 1` and CUT, so the result is
 * still at most `max`. Never splits a surrogate pair.
 */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = Math.max(0, max - CUT.length);
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return `${s.slice(0, end)}${CUT}`;
}
