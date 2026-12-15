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
  if (src === null || src === "") return null;
  const m =
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src);
  const body = m?.[1];
  if (body === undefined) return null;
  const facts: Fact[] = [];
  let open: Fact | null = null;
  let block = false; // a `>` or `|` scalar: its lines are one text
  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const top = /^([^\s:#-][^:]*?)\s*:(?:\s+(.*))?$/.exec(line);
    const key = top?.[1];
    if (key !== undefined) {
      const v = unquote(top?.[2] ?? "");
      block = /^[|>][-+]?$/.test(v);
      open = {
        key: key.trim(),
        value: v !== "" && !block ? inlineList(v) : block ? "" : [],
      };
      facts.push(open);
      continue;
    }
    if (open === null) continue;
    if (block) {
      open.value =
        `${typeof open.value === "string" ? open.value : ""} ${line.trim()}`.trim();
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    const text = unquote(item?.[1] ?? line.trim());
    if (text === "") continue;
    if (typeof open.value === "string")
      open.value = open.value !== "" ? [open.value, text] : [text];
    else open.value.push(text);
  }
  for (const f of facts) {
    const [only, ...more] = Array.isArray(f.value) ? f.value : [];
    if (only !== undefined && more.length === 0) f.value = only;
  }
  return facts.filter((f) =>
    Array.isArray(f.value) ? f.value.length > 0 : f.value !== "",
  );
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
/** `[a, b]` → ["a", "b"]; anything else stays a string. */
const inlineList = (v: string): string | string[] => {
  const inner = /^\[(.*)\]$/.exec(v)?.[1];
  return inner === undefined
    ? v
    : inner.split(",").map(unquote).filter(Boolean);
};

/** A key as a label: words, not identifiers (`last_reviewed` → "Last reviewed"). */
export const factLabel = (k: string) => {
  const w = k.replace(/[_-]+/g, " ").trim();
  return w.charAt(0).toUpperCase() + w.slice(1);
};

export interface Heading {
  level: 2 | 3 | 4;
  id: string;
  /** The heading's words, plain. */
  text: string;
  /** The same words in runs, `code` where the heading set them as inline code (an endpoint). */
  parts: { text: string; code: boolean }[];
}

/** A heading in an outline, with the headings under it. */
export interface Branch {
  head: Heading;
  kids: Branch[];
}

/** The document's h2s, h3s and h4s, from their ids (the engine's `user-content-<slug>`, or the
 * docs' own): its outline. */
export function outline(html: string): Heading[] {
  const out: Heading[] = [];
  for (const m of html.matchAll(
    /<h([234])\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/g,
  )) {
    const [, level, id, inner] = m;
    if (id === undefined || inner === undefined) continue;
    const parts = inner
      .split(/(<code\b[^>]*>[\s\S]*?<\/code>)/)
      .map((p) => ({
        text: decode(p.replace(/<[^>]+>/g, "")),
        code: p.startsWith("<code"),
      }))
      .filter((p) => p.text !== "");
    const first = parts[0];
    const last = parts.at(-1);
    if (first !== undefined) first.text = first.text.trimStart();
    if (last !== undefined) last.text = last.text.trimEnd();
    const text = parts
      .map((p) => p.text)
      .join("")
      .trim();
    if (text !== "")
      out.push({
        level: level === "2" ? 2 : level === "3" ? 3 : 4,
        id,
        text,
        parts,
      });
  }
  return out;
}

const decode = (s: string) =>
  s.replace(
    /&(amp|lt|gt|quot|#39|#x27);/g,
    (_, e: string) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" })[e] ??
      "",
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
  const [whole, title] = m ?? [];
  return whole !== undefined && title !== undefined
    ? { title, rest: wrapped.slice(whole.length) }
    : { title: null, rest: wrapped };
}
