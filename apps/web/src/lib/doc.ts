// A Markdown file read as a document: its front matter as facts, its outline from its headings,
// and its rendered HTML split so the facts sit under its title. Pure functions over text the page
// already has (the blob and the engine's render), so reading costs no extra call.

/** One fact from front matter: the key as written, and its value as text or a list of texts. */
export interface Fact {
  key: string;
  value: string | string[];
}

/**
 * Front matter: a leading `---` block, closed by `---` or `...`, of whatever keys a writer gives.
 * Read as the simple YAML people write by hand: `key: value`, a key followed by `- item` lines, and
 * a key over indented `sub: value` lines (kept as "sub: value" items). Quotes are dropped. Anything
 * else is kept as text, never thrown away and never parsed as code. Returns null without a block.
 */
export function frontMatter(src: string | null): Fact[] | null {
  if (!src) return null;
  const m =
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return null;
  const facts: Fact[] = [];
  let open: Fact | null = null;
  let block = false; // a `>` or `|` scalar: its lines are one text
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const top = /^([^\s:#-][^:]*?)\s*:(?:\s+(.*))?$/.exec(line);
    if (top) {
      const v = unquote(top[2] ?? "");
      block = /^[|>][-+]?$/.test(v);
      open = {
        key: top[1].trim(),
        value: v && !block ? inlineList(v) : block ? "" : [],
      };
      facts.push(open);
      continue;
    }
    if (!open) continue;
    if (block) {
      open.value = `${open.value as string} ${line.trim()}`.trim();
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    const text = item ? unquote(item[1]) : unquote(line.trim());
    if (!text) continue;
    if (typeof open.value === "string")
      open.value = open.value ? [open.value, text] : [text];
    else open.value.push(text);
  }
  for (const f of facts)
    if (Array.isArray(f.value) && f.value.length === 1) f.value = f.value[0];
  return facts.filter((f) =>
    Array.isArray(f.value) ? f.value.length : f.value !== "",
  );
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
/** `[a, b]` → ["a", "b"]; anything else stays a string. */
const inlineList = (v: string): string | string[] => {
  const m = /^\[(.*)\]$/.exec(v);
  return m ? m[1].split(",").map(unquote).filter(Boolean) : v;
};

/** A key as a label: words, not identifiers (`last_reviewed` → "Last reviewed"). */
export const factLabel = (k: string) => {
  const w = k.replace(/[_-]+/g, " ").trim();
  return w.charAt(0).toUpperCase() + w.slice(1);
};

export interface Heading {
  level: 2 | 3;
  id: string;
  text: string;
}

/** The document's h2s and h3s, from the engine's ids (`user-content-<slug>`). */
export function outline(html: string): Heading[] {
  const out: Heading[] = [];
  for (const m of html.matchAll(
    /<h([23])\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/g,
  )) {
    const text = decode(m[3].replace(/<[^>]+>/g, "")).trim();
    if (text) out.push({ level: Number(m[1]) as 2 | 3, id: m[2], text });
  }
  return out;
}

const decode = (s: string) =>
  s.replace(
    /&(amp|lt|gt|quot|#39|#x27);/g,
    (_, e) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[
        e as string
      ]!,
  );

/**
 * The rendered HTML, split at its title: a leading h1 (the document's own title) and the rest, so
 * the facts can sit between them. Tables are wrapped so a wide one scrolls inside the measure, not
 * the page (a focusable, named region: WCAG 2.1.1 for keyboard scrolling).
 */
export function splitTitle(html: string): {
  title: string | null;
  rest: string;
} {
  const wrapped = html
    .replace(
      /<table>/g,
      '<div class="doc-table" tabindex="0" role="region" aria-label="Table">' +
        "<table>",
    )
    .replace(/<\/table>/g, "</table></div>");
  const m = /^\s*(<h1[\s>][\s\S]*?<\/h1>)/.exec(wrapped);
  return m
    ? { title: m[1], rest: wrapped.slice(m[0].length) }
    : { title: null, rest: wrapped };
}
