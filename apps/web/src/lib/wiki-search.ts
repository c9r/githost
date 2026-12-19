// A wiki's pages found by what's in them (program#442): the repository search's Wiki kind, read from
// the wiki's own index (apps/repo wiki-index-ops.ts), where a word matches in any of its forms.
import type * as Wiki from "@githost/repo/wiki";
import type { SearchWikis } from "./api";

/** A piece of a passage, and whether the search matched it. */
export type Piece = readonly [text: string, hit: boolean];

export interface WikiHit {
  readonly name: string;
  readonly title: string;
  /** The folder its file is in; undefined at the top. */
  readonly folder: string | undefined;
  readonly passages: readonly (readonly Piece[])[];
  /** Across wikis: the repository whose wiki it is (`owner/name`), the page's address, and its last edit. */
  readonly repo?: string | undefined;
  readonly href?: string | undefined;
  readonly updated?: { readonly at: number; readonly by: string } | undefined;
}

export interface WikiResults {
  readonly total_count: number;
  readonly incomplete_results: boolean;
  readonly unindexed?: readonly string[];
  readonly items: readonly WikiHit[];
}

/** What a code search asks that a wiki's doesn't: qualifiers (`repo:`, `path:`) and /regexes/. */
const NOT_WORDS = /^(?:-?[a-z_]+:\S+|\/(?:[^/\\]|\\.)+\/)$/i;

/** The words of `q` the wiki's index looks for, and what of `q` was left out; null with no words left. */
export function pagesQuery(
  q: string,
  term: RegExp,
): { readonly q: string | null; readonly ignored: readonly string[] } {
  const terms = q.match(term) ?? [];
  const ignored = terms.filter((t) => NOT_WORDS.test(t));
  const words = terms.filter((t) => !NOT_WORDS.test(t)).join(" ");
  return { q: words === "" ? null : words, ignored };
}

/** How much of a line is shown: a paragraph is often one line. */
const LONGEST = 240;
const LISTED = 3;
/** What a line of Markdown opens with, before its words. */
const MARKER = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/;

type Span = readonly [from: number, to: number];

/** Markdown written around words: code, a [[link]] with its label, a [link](address) or image, strong, emphasis. */
const MARKUP =
  /`(?<code>[^`]+)`|\[\[(?:[^\]|]*\|)?(?<page>[^\]|]+)\]\]|!?\[(?<link>[^[\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)|\*\*(?=[^\s*])(?<strong>[^*]+)\*\*|(?<![\w*])\*(?=[^\s*])(?<em>[^*]+)\*(?![\w*])/dg;

/** Where in `text` the markup is, the words inside it left out. Code's words are its own. */
function markup(text: string, at = 0): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(MARKUP)) {
    const [from, to] = m.indices?.[0] ?? [0, 0];
    // A match is of one kind, and the other kinds' groups are undefined.
    const kinds: Readonly<Record<string, Span | undefined>> =
      m.indices?.groups ?? {};
    const inner = Object.values(kinds).find((span) => span !== undefined);
    if (inner === undefined) continue;
    const [start, end] = inner;
    out.push([at + from, at + start]);
    if (kinds["code"] === undefined)
      out.push(...markup(text.slice(start, end), at + start));
    out.push([at + end, at + to]);
  }
  return out;
}

/**
 * A line without its markup, and its matches where they are then. A match that's only in the markup
 * (a link's address) is still shown: the line is left as it was written.
 */
function asWords(
  line: string,
  matches: readonly Span[],
): { readonly line: string; readonly matches: readonly Span[] } {
  const all = markup(line);
  const meets = (a: Span, b: Span) => a[0] < b[1] && b[0] < a[1];
  const read = matches.some((m) => !all.some((c) => meets(m, c)));
  const cuts = read ? all : [];
  const moved = (i: number) =>
    i - cuts.reduce((n, [s, e]) => n + Math.max(0, Math.min(i, e) - s), 0);
  let words = "";
  let at = 0;
  for (const [s, e] of cuts) {
    words += line.slice(at, s);
    at = e;
  }
  return {
    line: words + line.slice(at),
    matches: matches.map(([s, e]) => [moved(s), moved(e)] as const),
  };
}

/** A matching line, read as words, around its first match. */
export function passage(
  written: string,
  matches: readonly { readonly indices: readonly [number, number] }[],
): Piece[] {
  const { line, matches: spans } = asWords(
    written,
    matches.map((m) => m.indices).toSorted((a, b) => a[0] - b[0]),
  );
  const first = spans[0]?.[0] ?? 0;
  let from = Math.min(MARKER.exec(line)?.[0].length ?? 0, first);
  let to = line.trimEnd().length;
  if (to - from > LONGEST) {
    if (first - from > LONGEST / 3) {
      const near = first - Math.floor(LONGEST / 3);
      const space = line.indexOf(" ", near);
      from = space === -1 || space >= first ? near : space + 1;
    }
    if (to - from > LONGEST) {
      const space = line.lastIndexOf(" ", from + LONGEST);
      to = space <= first ? from + LONGEST : space;
    }
  }
  const out: Piece[] = [];
  const opens = line.slice(0, from);
  if (opens.length > (MARKER.exec(line)?.[0].length ?? 0))
    out.push(["… ", false]);
  let at = from;
  for (const [s, e] of spans) {
    const start = Math.max(s, at);
    const end = Math.min(e, to);
    if (end <= start) continue;
    if (start > at) out.push([line.slice(at, start), false]);
    out.push([line.slice(start, end), true]);
    at = end;
  }
  if (at < to) out.push([line.slice(at, to), false]);
  if (to < line.trimEnd().length) out.push([" …", false]);
  return out;
}

/** A page's lines as passages: each read as words, "… " where the line goes on. */
function passages(
  lines: readonly {
    readonly text: string;
    readonly ranges: readonly Wiki.Range[];
    readonly before: boolean;
    readonly after: boolean;
  }[],
): (readonly Piece[])[] {
  return lines.slice(0, LISTED).map((l) => {
    const words = passage(
      l.text,
      l.ranges.map((indices) => ({ indices })),
    );
    return [
      ...(l.before && words[0]?.[0].startsWith("… ") !== true
        ? [["… ", false] as const]
        : []),
      ...words,
      ...(l.after && words.at(-1)?.[0].endsWith(" …") !== true
        ? [[" …", false] as const]
        : []),
    ];
  });
}

/** The folder of a file's path; undefined at the top. */
const folderOf = (path: string): string | undefined => {
  const at = path.lastIndexOf("/");
  return at === -1 ? undefined : path.slice(0, at);
};

/** The wiki's index's answer as the pages it found: the wiki's, while it's read the first time, among those not ready. */
export function pagesFound(found: Wiki.Found, wiki: string): WikiResults {
  return {
    total_count: found.total,
    incomplete_results: found.state === "behind" || found.truncated,
    ...(found.state === "new" ? { unindexed: [wiki] } : {}),
    items: found.pages.map((p) => ({
      name: p.name,
      title: p.title,
      folder: folderOf(p.path),
      passages: passages(p.lines),
    })),
  };
}

/** The search across wikis as the rows the page lists: each with its repository, address and last edit. */
export function wikisFound(answer: SearchWikis): WikiResults {
  return {
    total_count: answer.items.length,
    incomplete_results: false,
    items: answer.items.map((p) => {
      const at = p.updated_at == null ? Number.NaN : Date.parse(p.updated_at);
      return {
        name: p.name,
        title: p.title,
        folder: folderOf(p.path),
        passages: passages(
          p.lines.map((l) => ({
            text: l.text,
            ranges: l.ranges,
            before: false,
            after: l.more,
          })),
        ),
        repo: p.repository.full_name,
        href: p.page,
        // Only when both are known: a push's tip isn't necessarily who changed the page.
        ...(Number.isNaN(at) || p.updated_by == null
          ? {}
          : { updated: { at, by: p.updated_by.login } }),
      };
    }),
  };
}

/** A `repo:owner/name` in a search across wikis: that wiki's own search, with the rest of the words. */
export function wikiNamed(
  q: string,
): { readonly repo: string; readonly q: string } | null {
  const m = /(?:^|\s)repo:([\w.-]+\/[\w.-]+)(?=\s|$)/i.exec(q);
  if (m === null) return null;
  const repo = (m[1] ?? "").replace(/\.wiki$/i, "");
  return {
    repo,
    q: (q.slice(0, m.index) + " " + q.slice(m.index + m[0].length))
      .replace(/\s+/g, " ")
      .trim(),
  };
}
