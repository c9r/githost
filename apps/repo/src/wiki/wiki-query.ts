// A wiki search's words as FTS5 reads them, and its marked text as lines (wiki-index-ops.ts). Pure.
//
// Words all have to be there, in any of their forms. "Quoted words" are a phrase, NOT leaves out
// pages with the next word or phrase, OR is either side of it, and a word ending in * is the start of
// one. A word with punctuation in it (`save_wiki_page`, `away.ts`, `#395`) is a phrase too: the index
// splits it as it split the page, and its parts have to be together and in order.
import type * as Wiki from "./wiki.ts";

/** Words one search matches at most: those past it are left out, as commit search does. */
const MAX_WORDS = 16;
/** Lines shown of a page, and the most of one line. */
const MAX_LINES = 5;
const MAX_LINE = 1000;

/** What highlight() puts around a match. Neither is kept in a page's text (wiki-index-ops.ts). */
const OPEN = "\u0001";
const CLOSE = "\u0002";

/** What the index's tokenizer takes as part of a word. */
const HAS_WORD = /[\p{L}\p{N}]/u;

/** One word or phrase, quoted, so FTS5's own syntax in it is only text. */
function termOf(raw: string): string | undefined {
  const phrase = /^"([^"]*)"?$/.exec(raw)?.[1];
  const text = phrase ?? raw;
  if (!HAS_WORD.test(text)) return undefined;
  const starts = phrase === undefined && /[\p{L}\p{N}]\*$/u.test(raw);
  return '"' + text.replaceAll('"', " ") + '"' + (starts ? "*" : "");
}

/** `q` as an FTS5 match, or why it can't be one. */
function matchOf(
  q: string,
):
  | { readonly ok: true; readonly match: string }
  | { readonly ok: false; readonly message: string } {
  const groups: { readonly all: string[]; readonly none: string[] }[] = [
    { all: [], none: [] },
  ];
  let not = false;
  let words = 0;
  // A phrase is quoted from the start of a word to a closing quote. A quote inside a word is a
  // character of it, so one left open never takes the rest of the search as its phrase.
  for (const raw of q.match(/"[^"]*"|\S+/g) ?? []) {
    if (raw === "AND") continue;
    if (raw === "OR") {
      groups.push({ all: [], none: [] });
      not = false;
      continue;
    }
    if (raw === "NOT") {
      not = true;
      continue;
    }
    const term = termOf(raw);
    if (term === undefined) continue;
    if (++words > MAX_WORDS) break;
    const group = groups.at(-1);
    (not ? group?.none : group?.all)?.push(term);
    not = false;
  }
  const said = groups.filter((g) => g.all.length > 0 || g.none.length > 0);
  if (said.length === 0)
    return { ok: false, message: "q: say a word to look for" };
  if (said.some((g) => g.all.length === 0))
    return {
      ok: false,
      message: "q: say a word to look for beside what NOT leaves out",
    };
  return {
    ok: true,
    match: said
      .map(
        (g) =>
          "((" +
          g.all.join(" AND ") +
          ")" +
          (g.none.length > 0 ? " NOT (" + g.none.join(" OR ") + ")" : "") +
          ")",
      )
      .join(" OR "),
  };
}

/** A line of marked text: the text without its marks, and where they were. */
interface Marked {
  readonly text: string;
  readonly ranges: readonly Wiki.Range[];
}

/** Each line of `marked` in turn. A match that runs over a line's end is marked on both. */
function* linesOf(marked: string): Generator<Marked> {
  let open = false;
  for (const line of marked.split(/\r?\n/)) {
    let text = "";
    let from = 0;
    const ranges: Wiki.Range[] = [];
    for (let at = 0; at < line.length;) {
      const mark = line.indexOf(open ? CLOSE : OPEN, at);
      const end = mark === -1 ? line.length : mark;
      text += line.slice(at, end);
      at = end + 1;
      if (mark === -1) break;
      if (open) {
        if (text.length > from) ranges.push([from, text.length]);
      } else from = text.length;
      open = !open;
    }
    if (open && text.length > from) ranges.push([from, text.length]);
    yield { text, ranges };
  }
}

/** `text` with nothing in it that reads as a mark. */
const unmarked = (text: string): string =>
  text.replaceAll(OPEN, " ").replaceAll(CLOSE, " ");

/** Not in the middle of a character written as two. */
const whole = (text: string, at: number): number =>
  at > 0 && at < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(at))
    ? at - 1
    : at;

/** At most MAX_LINE of a line, around its first match. */
function cut(line: number, { text, ranges }: Marked): Wiki.FoundLine {
  const first = ranges[0]?.[0] ?? 0;
  const start =
    text.length <= MAX_LINE || first < MAX_LINE / 2
      ? 0
      : whole(text, first - MAX_LINE / 4);
  const end = whole(text, Math.min(text.length, start + MAX_LINE));
  return {
    line,
    text: text.slice(start, end),
    ranges: ranges
      .filter(([a]) => a >= start && a < end)
      .map(([a, b]): Wiki.Range => [a - start, Math.min(b, end) - start]),
    before: start > 0,
    after: end < text.length,
  };
}

/**
 * The lines of a page to show, in the page's order: those with the most different matches, the
 * earlier ones first where they're even.
 */
function showing(marked: string): Wiki.FoundLine[] {
  const hits: { line: number; at: Marked; kinds: number }[] = [];
  let line = 0;
  for (const at of linesOf(marked)) {
    line++;
    if (at.ranges.length === 0) continue;
    const kinds = new Set(
      at.ranges.map(([a, b]) => at.text.slice(a, b).toLowerCase()),
    ).size;
    hits.push({ line, at, kinds });
  }
  return hits
    .toSorted((a, b) =>
      a.kinds === b.kinds ? a.line - b.line : b.kinds - a.kinds,
    )
    .slice(0, MAX_LINES)
    .toSorted((a, b) => a.line - b.line)
    .map((h) => cut(h.line, h.at));
}

export {
  CLOSE,
  MAX_LINE,
  MAX_LINES,
  OPEN,
  linesOf,
  matchOf,
  showing,
  unmarked,
};
