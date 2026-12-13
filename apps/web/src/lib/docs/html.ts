// Turns a docs page's rendered Markdown (Astro's HTML for a docs/*.md file) into the page's
// article: the h1 taken out (PageHeader shows it), relative links pointed at /docs routes or the
// source repository, shots named as `![alt](../shots/x.webp)` made into <picture>s with the light
// and dark (and phone) cuts, code blocks given a language label and a copy button, wide tables
// given a scrolling frame. Pure string work at build time (the pages are prerendered).
import { posix } from "node:path";

export interface Shot {
  /** Public URLs of each cut. */
  light: string;
  dark: string;
  /** The 390px cuts, made for every shot docs:shots takes; both or neither. */
  phone?: { light: string; dark: string } | undefined;
  width: number;
  height: number;
}

export interface TransformContext {
  /** The page's file, relative to the repository root (`docs/using/ci.md`). */
  source: string;
  /** A repository path (`docs/api/auth.md`) → its /docs URL, or undefined if it isn't a docs page. */
  page: (path: string) => string | undefined;
  /** A shot's name (`pull` for docs/shots/pull.webp) → its cuts, or undefined if none were made. */
  shot: (name: string) => Shot | undefined;
  /** Where a repository file that isn't a docs page is shown (`…/blob/main/<path>`). */
  repoFile: (path: string) => string;
}

export interface Transformed {
  html: string;
  /** The h1's text, as written. */
  title: string | undefined;
  /** The h1's id: links to it (`gh.md#gh-the-github-cli`) land on the page's header. */
  anchor: string | undefined;
  /** Shots the page names that don't exist (scripts/docs-shots.ts --check fails on any). */
  missingShots: string[];
}

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const decode = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const text = (html: string): string =>
  decode(html.replace(/<[^>]+>/g, "")).trim();
const external = (url: string): boolean =>
  /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");

/** A shot named in Markdown: a path into docs/shots/ ending in .webp/.png. */
const SHOT = /^docs\/shots\/([a-z0-9-]+)\.(?:webp|png)$/;

export function transform(html: string, ctx: TransformContext): Transformed {
  const dir = posix.dirname(ctx.source);
  const missingShots: string[] = [];
  let title: string | undefined;
  let anchor: string | undefined;

  // The h1 (the first one; a docs page has one).
  html = html.replace(/<h1[^>]*>([\s\S]*?)<\/h1>\s*/, (tag, inner: string) => {
    title = text(inner);
    anchor = attr(tag, "id");
    return "";
  });

  // Links: relative ones resolve against the page's folder.
  html = html.replace(/<a\s[^>]*>/g, (tag) => {
    const href = attr(tag, "href");
    if (
      href === undefined ||
      href.startsWith("#") ||
      href.startsWith("/") ||
      external(decode(href))
    )
      return tag;
    const raw = decode(href);
    const hash = raw.indexOf("#");
    const path = posix.normalize(
      posix.join(dir, decodeURI(hash < 0 ? raw : raw.slice(0, hash))),
    );
    const frag = hash < 0 ? "" : raw.slice(hash);
    const to = ctx.page(path) ?? ctx.repoFile(path);
    return tag.replace(/\shref="[^"]*"/, ` href="${esc(to + frag)}"`);
  });

  // Shots: an image alone in its paragraph becomes a figure; inline, just the picture.
  const picture = (
    tag: string,
  ): { html: string; caption: string | undefined } | undefined => {
    const src = attr(tag, "src");
    if (src === undefined || external(decode(src))) return undefined;
    const path = posix.normalize(posix.join(dir, decodeURI(decode(src))));
    const name = SHOT.exec(path)?.[1];
    if (name === undefined) return undefined;
    const alt = attr(tag, "alt") ?? "";
    const caption = attr(tag, "title");
    const s = ctx.shot(name);
    if (s === undefined) {
      missingShots.push(name);
      return {
        html: `<span class="docs-shot-missing">Screenshot to come: ${alt}</span>`,
        caption,
      };
    }
    const phone = (u: string, scheme: string): string =>
      `<source media="(max-width: 40rem) and (prefers-color-scheme: ${scheme})" srcset="${u}">`;
    return {
      html:
        `<picture>${s.phone === undefined ? "" : phone(s.phone.dark, "dark") + phone(s.phone.light, "light")}` +
        `<source media="(prefers-color-scheme: dark)" srcset="${s.dark}">` +
        `<img src="${s.light}" alt="${alt}" width="${s.width}" height="${s.height}" loading="lazy" decoding="async"></picture>`,
      caption,
    };
  };
  html = html.replace(/<p>\s*(<img\s[^>]*>)\s*<\/p>/g, (m, img: string) => {
    const p = picture(img);
    if (p === undefined) return m;
    const caption =
      p.caption === undefined || p.caption === ""
        ? ""
        : `<figcaption>${p.caption}</figcaption>`;
    return `<figure class="docs-shot">${p.html}${caption}</figure>`;
  });
  html = html.replace(/<img\s[^>]*>/g, (img) => {
    if (img.includes('loading="lazy"')) return img; // already a shot
    const p = picture(img);
    if (p !== undefined) return p.html;
    // Any other relative image: the file in the repository.
    const src = attr(img, "src");
    if (src === undefined || external(decode(src)) || src.startsWith("/"))
      return img;
    return img.replace(
      /\ssrc="[^"]*"/,
      ` src="${esc(ctx.repoFile(posix.normalize(posix.join(dir, decodeURI(decode(src))))) + "?raw=true")}"`,
    );
  });

  // Code blocks: a frame with the language and a copy button (the button is shown by script).
  html = html.replace(
    /<pre([^>]*)>\s*<code([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/g,
    (_m, _pre: string, code: string, body: string) => {
      const lang = /class="[^"]*language-([\w+#.-]+)/.exec(code)?.[1];
      const label =
        lang !== undefined && lang !== "text" && lang !== "plain"
          ? `<span class="docs-code-lang">${esc(lang)}</span>`
          : "";
      return (
        `<div class="docs-code">${label}<button type="button" class="docs-copy" data-copy hidden>Copy</button>` +
        `<pre tabindex="0"><code${code}>${body}</code></pre></div>`
      );
    },
  );

  return { html, title, anchor, missingShots };
}
