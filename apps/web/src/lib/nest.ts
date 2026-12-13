/**
 * Markdown rendered inside a page that has its own subject (a README under the repository, a
 * status under the record, release notes under the release) is a part of that page: its top
 * heading sits one level under the heading it's shown under (`under`: 1 below the page's h1, 2
 * inside an h2's section). Its headings shift down only as far as that takes (a body that starts
 * at h2 under an h1 stays as written) and never skip a level. Each keeps its element, so it keeps
 * its look, and takes the deeper level as aria-level. The engine's sanitized output has no
 * aria-level of its own.
 */
export function nested(html: string, under = 1): string {
  const levels = [...html.matchAll(/<h([1-6])(?=[\s>])/g)].map((m) =>
    Number(m[1]),
  );
  if (levels.length === 0) return html;
  const shift = under + 1 - Math.min(...levels);
  if (shift <= 0) return html;
  return html.replace(
    /<h([1-6])(?=[\s>])/g,
    (_m: string, n: string) =>
      `<h${n} aria-level="${Math.min(6, Number(n) + shift)}"`,
  );
}
