/**
 * Markdown rendered inside a page that has its own subject (a README under the repository, a
 * status under the record, release notes under the release) is a part of that page: its headings
 * sit one level under the page's. Each keeps its element, so it keeps its look, and takes an
 * aria-level one deeper, so the page has one h1 (its subject) and a screen reader's outline nests.
 * The engine's sanitized output has no aria-level of its own.
 */
export function nested(html: string): string {
  return html.replace(
    /<h([1-6])(?=[\s>])/g,
    (_m: string, n: string) =>
      `<h${n} aria-level="${Math.min(6, Number(n) + 1)}"`,
  );
}
