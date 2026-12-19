// The docs collection's loader: githost's own Markdown files, rendered by Astro's Markdown
// processor. Why not `glob`: Astro resolves a Markdown image's relative path as an asset to import,
// and a shot (`![…](../shots/pull-branch.webp)`) names files that only exist in their light and
// dark cuts (pull-branch.light.webp, …). So a shot is handed to the processor as an <img> tag,
// which Astro leaves alone, and lib/docs/html.ts makes it a <picture>. The file itself is unchanged,
// so it still reads in the file view.
import type { Loader } from "astro/loaders";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface DocsLoaderOptions {
  /** The repository root. */
  root: string;
  /** Files to load, relative to the root. */
  files: () => string[];
  /** A file's id (its page's path under /docs). */
  id: (file: string) => string;
  /** Front matter for a file that has none. */
  defaults?: ((file: string) => Record<string, unknown>) | undefined;
}

/** Simple YAML front matter: `key: value` lines, values plain, quoted or numbers. */
export function frontMatter(src: string): {
  data: Record<string, unknown>;
  body: string;
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(src);
  if (m === null) return { data: {}, body: src };
  const data: Record<string, unknown> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv === null) continue;
    const v = kv[2]!.trim();
    data[kv[1]!] = /^-?\d+(\.\d+)?$/.test(v)
      ? Number(v)
      : /^"(?:[^"\\]|\\.)*"$/.test(v)
        ? (JSON.parse(v) as string) // a whole JSON string literal parses to a string
        : v.replace(/^'(.*)'$/, "$1");
  }
  return { data, body: src.slice(m[0].length) };
}

const attr = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Shot images (`![alt](…shots/x.webp "caption")`) as <img> tags, outside code. A shot alone on
 *  its line goes in a <p>, as Markdown's own image would: a bare tag on its own line is an HTML
 *  block with no paragraph, and lib/docs/html.ts makes a figure (the frame) of a paragraph holding
 *  only an image. */
export function shotTags(body: string): string {
  let fence = false;
  return body
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      if (fence) return line;
      const tagged = shotTag(line);
      return /^\s*<img [^>]*>\s*$/.test(tagged) && tagged !== line
        ? tagged.replace(/(<img [^>]*>)/, "<p>$1</p>")
        : tagged;
    })
    .join("\n");
}

function shotTag(line: string): string {
  return line.replace(
    /!\[([^\]]*)\]\(((?:\.\.\/)*shots\/[a-z0-9-]+\.(?:webp|png))(?:\s+"([^"]*)")?\)/g,
    (_m, alt: string, src: string, title: string | undefined) =>
      `<img src="${src}" alt="${attr(alt)}"${title === undefined || title === "" ? "" : ` title="${attr(title)}"`}>`,
  );
}

export function docsLoader(o: DocsLoaderOptions): Loader {
  return {
    name: "githost-docs",
    load: async (ctx) => {
      ctx.store.clear();
      for (const file of o.files()) {
        const raw = readFileSync(join(o.root, file), "utf8");
        const { data, body } = frontMatter(raw);
        const id = o.id(file);
        const parsed = await ctx.parseData({
          id,
          data: { ...o.defaults?.(file), ...data },
        });
        ctx.store.set({
          id,
          data: parsed,
          body,
          filePath: file,
          digest: ctx.generateDigest(raw),
          rendered: await ctx.renderMarkdown(shotTags(body)),
        });
      }
    },
  };
}

/** Markdown files under `dir` (relative to root), skipping `skip` directory names. */
export function markdownFiles(
  root: string,
  dir: string,
  skip: string[],
): string[] {
  const walk = (d: string): string[] =>
    readdirSync(join(root, d)).flatMap((f) => {
      const p = join(d, f);
      if (statSync(join(root, p)).isDirectory())
        return skip.includes(f) ? [] : walk(p);
      return f.endsWith(".md") ? [relative(".", p).split("\\").join("/")] : [];
    });
  return walk(dir).sort();
}
