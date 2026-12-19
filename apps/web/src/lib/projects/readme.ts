// A Project's README as HTML. A Project has no repository, and the engine's renderer works on a
// repository's grant, so the page renders it itself, with no subrequest. Its text is whoever may
// write the Project's, and a public Project's is read by anyone, so nothing in it becomes markup of
// its own: raw HTML is shown as written, a link goes only to http, https, mailto or this site, and
// an image is a link to it, so reading a README never makes the reader's browser call elsewhere.

import { Marked } from "marked";

const escape = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Where a link may go, or undefined: judged as a browser reads it, by the URL parser. */
export function safeHref(href: string): string | undefined {
  const here = "https://readme.invalid";
  let url: URL;
  try {
    url = new URL(href, here + "/");
  } catch {
    return undefined;
  }
  if (url.origin === here) return url.pathname + url.search + url.hash;
  return url.protocol === "https:" ||
    url.protocol === "http:" ||
    url.protocol === "mailto:"
    ? url.href
    : undefined;
}

const anchor = (href: string, inner: string): string => {
  const to = safeHref(href);
  return to === undefined
    ? inner
    : `<a href="${escape(to)}" rel="nofollow noopener noreferrer">${inner}</a>`;
};

const marked = new Marked({
  gfm: true,
  async: false,
  renderer: {
    html: ({ text }) => escape(text),
    link({ href, tokens }) {
      return anchor(href, this.parser.parseInline(tokens));
    },
    image: ({ href, text }) =>
      anchor(href, escape(text === "" ? "Image" : text)),
    // One step down: the Project's name is the page's h1.
    heading({ tokens, depth }) {
      const h = `h${String(Math.min(6, depth + 1))}`;
      return `<${h}>${this.parser.parseInline(tokens)}</${h}>\n`;
    },
    checkbox: ({ checked }) => (checked ? "☑ " : "☐ "),
    code: ({ text }) =>
      `<pre tabindex="0"><code>${escape(text)}</code></pre>\n`,
  },
});

/** The README as HTML; undefined for none. */
export function readmeHtml(readme: string | null): string | undefined {
  if (readme === null || readme.trim() === "") return undefined;
  return marked.parse(readme, { async: false });
}
