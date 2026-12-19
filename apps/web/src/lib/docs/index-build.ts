// The docs search index, built from githost's docs/ folder at build time (astro.config.ts serves
// it to the Worker as the virtual module `virtual:docs-search`, so search makes no subrequest and
// reads nothing at run time). One record per heading's section: the page, the heading, its anchor
// and the section's text as plain words. Node only.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { SECTIONS, docsHref } from "./sections.ts";

export interface IndexPage {
  href: string;
  title: string;
  /** The section's label ("API"), or "" for the docs home. */
  section: string;
  /** Its place in its section, the section's own index page first. */
  order: number;
}

export interface IndexRecord {
  /** Index into pages. */
  p: number;
  /** The heading's text ("" for the page's opening, before its first ## heading). */
  h: string;
  /** The heading's anchor ("" for the page's top). */
  a: string;
  /** 1 for the page's opening, else the heading's depth. */
  d: number;
  /** The section's text: prose, code and tables as plain words. */
  t: string;
}

export interface SearchIndex {
  pages: IndexPage[];
  records: IndexRecord[];
  /** Every word of every record (lowercased, sorted, unique), and for each the records holding it:
   * a query looks its words up here, so it scores only sections that can match. */
  vocab: string[];
  postings: number[][];
}

/** A text's words, as search splits them. */
export const wordsOf = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== "");

/** github-slugger's rule, as Astro's Markdown gives headings their ids. */
export const slug = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

/** Inline Markdown → plain text. Code spans are kept as written (`refs/for/<branch>`). */
export const plain = (s: string): string =>
  s
    // Links and images first: their text may hold a code span ([`gh`](…)).
    .replace(/!?\[((?:[^\]`]|`[^`]*`)*)\]\([^)]*\)/g, "$1")
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 !== 0
        ? part.replace(/^`+|`+$/g, "")
        : part
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
            .replace(/(\*\*|\*)([^*]+)\1/g, "$2")
            // Markers left where the emphasis wraps a code span (**`x`**): the split took the middle.
            .replace(/\*\*/g, "")
            // `_` emphasizes only between words, as CommonMark has it: merge_queue stays whole.
            .replace(
              /(^|[^\p{L}\p{N}_])(__|_)([^_]+?)\2(?![\p{L}\p{N}_])/gu,
              "$1$3",
            )
            // A code span that runs on past the line leaves its backtick unpaired here.
            .replace(/(^|[^\\])`+/g, "$1")
            .replace(/\\([\\`*_{}[\]()#+\-.!|<>])/g, "$1"),
    )
    .join("");

interface Doc {
  id: string;
  title: string;
  order: number;
  lines: string[];
}

function front(src: string): { data: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(src);
  if (m === null) return { data: {}, body: src };
  const data: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv !== null)
      data[kv[1]!] = kv[2]!.replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
  }
  return { data, body: src.slice(m[0].length) };
}

/** Every docs page's source: docs/**\/*.md but the moved lists, API.md and api/record.md (and shots), and ARCHITECTURE.md. */
export function readDocs(root: string): Doc[] {
  const docsDir = join(root, "docs");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = join(d, f);
      if (statSync(p).isDirectory())
        return f === "screenshots" || f === "shots" ? [] : walk(p);
      return f.endsWith(".md") ? [p] : [];
    });
  const docs: Doc[] = walk(docsDir)
    .filter((p) => !["API.md", "api/record.md"].includes(relative(docsDir, p)))
    .map((p) => {
      const rel = relative(docsDir, p).split("\\").join("/");
      const path = rel.replace(/\.md$/, "").replace(/(^|\/)index$/, "");
      const id = path === "" ? "index" : path;
      const { data, body } = front(readFileSync(p, "utf8"));
      const order = SECTIONS.some((s) => s.key === id)
        ? -1
        : Number(data.order ?? 100);
      return { id, title: data.title ?? id, order, lines: body.split("\n") };
    });
  docs.push({
    id: "contributing/architecture",
    title: "Architecture",
    order: 1,
    lines: readFileSync(join(root, "ARCHITECTURE.md"), "utf8").split("\n"),
  });
  return docs;
}

export function buildIndex(root: string): SearchIndex {
  const docs = readDocs(root);
  const pages: IndexPage[] = [];
  const records: IndexRecord[] = [];
  for (const doc of docs) {
    const key = doc.id.split("/")[0]!;
    const p =
      pages.push({
        href: docsHref(doc.id),
        title: doc.title,
        section: SECTIONS.find((s) => s.key === key)?.label ?? "",
        order: doc.order,
      }) - 1;
    const seen = new Map<string, number>();
    let cur: IndexRecord = { p, h: "", a: "", d: 1, t: "" };
    const text: string[] = [];
    const flush = () => {
      cur.t = text.join(" ").replace(/\s+/g, " ").trim();
      if (cur.t !== "" || cur.h !== "") records.push(cur);
      text.length = 0;
    };
    // Inline Markdown runs across line breaks (a bold phrase, a link, a code span), so prose goes to
    // plain() a paragraph at a time.
    const para: string[] = [];
    const endPara = () => {
      if (para.length > 0) text.push(plain(para.join(" ")));
      para.length = 0;
    };
    let fence = false;
    for (const line of doc.lines) {
      if (/^\s*(```|~~~)/.test(line)) {
        endPara();
        fence = !fence;
        continue;
      }
      const m = fence ? null : /^(#{1,6}) (.+?)\s*#*$/.exec(line);
      if (m !== null) {
        const h = plain(m[2]!).trim();
        const base = slug(h);
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        endPara();
        if (m[1]!.length === 1) continue; // the page's title: the page record carries it
        flush();
        cur = {
          p,
          h,
          a: n > 0 ? `${base}-${n}` : base,
          d: m[1]!.length,
          t: "",
        };
        continue;
      }
      if (fence) {
        text.push(line);
        continue;
      }
      // Table rules and pipes are layout, not words; a blank line, a list item or a table row
      // starts a new paragraph.
      if (/^\s*\|?\s*:?-{3,}/.test(line)) continue;
      if (line.trim() === "" || /^\s*(?:[-*+]|\d+\.|\|)\s/.test(line))
        endPara();
      if (line.trim() !== "")
        para.push(
          line.replace(/\|/g, " ").replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, ""),
        );
    }
    endPara();
    flush();
  }
  const byWord = new Map<string, number[]>();
  records.forEach((r, i) => {
    for (const w of new Set(wordsOf(`${pages[r.p]!.title} ${r.h} ${r.t}`))) {
      const list = byWord.get(w);
      if (list !== undefined) list.push(i);
      else byWord.set(w, [i]);
    }
  });
  const vocab = [...byWord.keys()].sort();
  return { pages, records, vocab, postings: vocab.map((w) => byWord.get(w)!) };
}

/** The page a record's link opens. */
export const recordHref = (index: SearchIndex, r: IndexRecord): string =>
  index.pages[r.p]!.href + (r.a !== "" ? `#${r.a}` : "");

export const _test = { posix };
