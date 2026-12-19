// A wiki's pages found by what's in them (program#395): the repository search's Wiki kind. A wiki is
// a repository, so this is its code search, asked for its pages alone and shown as pages.
import { nameOfTitle, titleOf } from "./wiki.ts";

/** A piece of a passage, and whether the search matched it. */
export type Piece = readonly [text: string, hit: boolean];

export interface WikiHit {
  readonly name: string;
  readonly title: string;
  /** The folder its file is in; undefined at the top. */
  readonly folder: string | undefined;
  readonly passages: readonly (readonly Piece[])[];
}

export interface WikiResults {
  readonly total_count: number;
  readonly incomplete_results: boolean;
  readonly unindexed?: readonly string[];
  readonly items: readonly WikiHit[];
}

/** Qualifiers that name other repositories: a wiki's search is of this wiki. */
const ELSEWHERE = /^(repo|fork|org|user):/i;

/** The code search for `q` among a wiki's pages, and what of `q` was left out; null with no words left. */
export function pagesQuery(
  q: string,
  term: RegExp,
): { readonly q: string | null; readonly ignored: readonly string[] } {
  const terms = q.match(term) ?? [];
  const ignored = terms.filter((t) => ELSEWHERE.test(t));
  const words = terms.filter((t) => !ELSEWHERE.test(t)).join(" ");
  // The wiki's own files (_Sidebar.md, _Footer.md, _Renamed.md) name pages without being any.
  return {
    q:
      words === ""
        ? null
        : `(${words}) extension:md -path:_Sidebar.md -path:_Footer.md -path:_Renamed.md`,
    ignored,
  };
}

/** How much of a line is shown: a paragraph is often one line. */
const LONGEST = 240;
const LISTED = 3;
/** What a line of Markdown opens with, before its words. */
const MARKER = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/;

/** What a [[link]] is written with around its words: its brackets, and the page a label stands for. */
const LINK = /\[\[(?:[^\]|]*\|)?|\]\]/g;

/** Pieces without their links' brackets; a match inside them stays. */
const unlinked = (pieces: readonly Piece[]): Piece[] =>
  pieces
    .map(([t, hit]): Piece => [hit ? t : t.replace(LINK, ""), hit])
    .filter(([t]) => t !== "");

/** A matching line, read as words, around its first match. */
export function passage(
  line: string,
  matches: readonly { readonly indices: readonly [number, number] }[],
): Piece[] {
  const spans = matches.map((m) => m.indices).toSorted((a, b) => a[0] - b[0]);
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
  return unlinked(out);
}

/** Code search's answer as the pages it found. */
export function pagesFound(found: {
  readonly total_count: number;
  readonly incomplete_results: boolean;
  readonly unindexed?: readonly string[];
  readonly items: readonly {
    readonly path: string;
    readonly text_matches?: readonly {
      readonly fragment: string;
      readonly matches: readonly {
        readonly indices: readonly [number, number];
      }[];
    }[];
  }[];
}): WikiResults {
  return {
    total_count: found.total_count,
    incomplete_results: found.incomplete_results,
    ...(found.unindexed === undefined ? {} : { unindexed: found.unindexed }),
    items: found.items.map((it) => {
      const at = it.path.lastIndexOf("/");
      const name = nameOfTitle(it.path.slice(at + 1).replace(/\.md$/i, ""));
      return {
        name,
        title: titleOf(name),
        folder: at === -1 ? undefined : it.path.slice(0, at),
        passages: (it.text_matches ?? [])
          .slice(0, LISTED)
          .map((m) => passage(m.fragment, m.matches)),
      };
    }),
  };
}
