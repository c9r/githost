// Docs search, run in the Worker over the index built at build time (lib/docs/index-build.ts): no
// subrequest, and work bounded by the size of the docs, which is fixed for a release. A query's
// words each match as a word's start (so "tok" finds "token", "self-host" finds "selfhost" and
// "self-hosting"); simple endings are dropped ("refused" finds "refuses" and "refusal"). Every
// word must match somewhere in a section (its page title, heading or text); if none does, the
// sections matching the most words are shown. A query of three words or more that few sections
// match whole goes on to those missing one word, after the full matches. Matches in a page's
// title weigh most, then the heading, then the text.
import type { IndexRecord, SearchIndex } from "./index-build.ts";

export interface Hit {
  href: string;
  page: string;
  section: string;
  /** The heading's text, or "" for a page's opening. */
  heading: string;
  /** Plain text around the first match, with matches marked: [text, marked][]. */
  snippet: [string, boolean][];
  score: number;
}

export interface Result {
  hits: Hit[];
  total: number;
  /** True when no section matched every word and these match only some. */
  partial: boolean;
}

// Lowercase only: it keeps each character where it was, so matches found in the folded text mark
// the same characters in the original.
const fold = (s: string): string => s.toLowerCase();

/** A query word → a pattern matching it at the start of a word, and a plain substring every match
 * contains (a fast native scan rules most sections out before the pattern runs). */
interface Pattern {
  re: RegExp;
  has: string;
  /** The word's first run of letters and digits: some word of a matching section starts with it. */
  first: string;
  /** The stem, hyphens and spaces out: a match that is the stem plus an ending (WHOLE) is the
   *  word itself; any longer is only a prefix ("pat" in "path"). */
  bare: string;
}
/** Endings that keep a word itself: "tokens", "refused", "PATs", "merging". */
const WHOLE = new Set([
  "",
  "s",
  "es",
  "e",
  "d",
  "ed",
  "ing",
  "al",
  "er",
  "ers",
]);
/** 1 for a whole-word match, 0.5 for a prefix of a longer word. */
const weight = (p: Pattern, captured: string): number =>
  WHOLE.has(captured.replace(/[- ]/g, "").slice(p.bare.length)) ? 1 : 0.5;
function pattern(word: string): Pattern {
  let stem = word;
  if (stem.length > 4) stem = stem.replace(/(?:ing|ed|es|s|al)$/, "");
  const body = stem
    .split("-")
    .map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
    .join("[- ]?");
  // The capture runs to the word's end, so a mark covers the whole word ("refused", not "refus").
  const has = stem
    .split("-")
    .reduce((a, b) => (b.length > a.length ? b : a), "");
  const first = stem.split(/[^\p{L}\p{N}]+/u).find((x) => x !== "") ?? stem;
  return {
    first,
    bare: stem.replace(/[- ]/g, ""),
    re: new RegExp(`(?:^|[^\\p{L}\\p{N}])(${body}[\\p{L}\\p{N}]*)`, "gu"),
    has,
  };
}

/** The words of a query: letters, digits, and `-`, `_`, `/`, `.` inside a word (paths, flags). */
export function words(q: string): string[] {
  return fold(q)
    .split(/[^\p{L}\p{N}_\-/.]+/u)
    .map((w) => w.replace(/^[-/.]+|[-/.]+$/g, ""))
    .filter((w) => w.length > 0)
    .slice(0, 8);
}

interface Folded {
  title: string;
  heading: string;
  text: string;
}

/** The records holding a word that starts with `prefix`: a binary search into the vocabulary,
 * then the postings of each word in the prefix's range. */
function holding(index: SearchIndex, prefix: string): Set<number> {
  const v = index.vocab;
  let lo = 0;
  let hi = v.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  const out = new Set<number>();
  for (let i = lo; i < v.length && v[i]!.startsWith(prefix); i++)
    for (const r of index.postings[i]!) out.add(r);
  return out;
}
const folded = new WeakMap<SearchIndex, (Folded | undefined)[]>();

/** A query of at least this many words, matched whole by fewer than NEAR_BELOW sections, goes on to
 *  sections that miss one of them. */
const NEAR_WORDS = 3;
const NEAR_BELOW = 3;

export function search(index: SearchIndex, q: string, limit = 20): Result {
  const ws = words(q);
  if (ws.length === 0) return { hits: [], total: 0, partial: false };
  let f = folded.get(index);
  if (f === undefined) {
    f = [];
    folded.set(index, f);
  }
  const cache = f;
  const foldOf = (i: number): Folded => {
    let x = cache[i];
    if (x === undefined) {
      const r = index.records[i]!;
      x = cache[i] = {
        title: fold(index.pages[r.p]!.title),
        heading: fold(r.h),
        text: fold(r.t),
      };
    }
    return x;
  };
  const pats = ws.map(pattern);
  const can = pats.map((p) => holding(index, p.first));
  const candidates = [...new Set(can.flatMap((c) => [...c]))].sort(
    (a, b) => a - b,
  );
  const phrase = ws.length > 1 ? fold(q).trim() : undefined;
  type Scored = { r: IndexRecord; i: number; score: number; matched: number };
  const scored: Scored[] = [];
  for (const i of candidates) {
    const r = index.records[i]!;
    const s = foldOf(i);
    let score = 0;
    let matched = 0;
    for (const [k, p] of pats.entries()) {
      if (!can[k]!.has(i)) continue;
      const inTitle = test(p, s.title);
      const inHeading = test(p, s.heading);
      const inText = count(p, s.text, 3);
      if (inTitle === 0 && inHeading === 0 && inText === 0) continue;
      matched++;
      score += inTitle * (r.d === 1 ? 12 : 4) + inHeading * 8 + inText;
    }
    if (matched === 0) continue;
    if (phrase !== undefined) {
      if (s.heading.includes(phrase) || (r.d === 1 && s.title.includes(phrase)))
        score += 10;
      else if (s.text.includes(phrase)) score += 4;
    }
    if (r.d <= 2) score += 1;
    // Contributing (the architecture, the UI guide) is for people changing githost: it ranks below
    // the pages for people using it when both match.
    if (index.pages[r.p]!.href.startsWith("/docs/contributing")) score *= 0.6;
    scored.push({ r, i, score, matched });
  }
  const best = scored.reduce((m, s) => Math.max(m, s.matched), 0);
  const partial = best < ws.length;
  const byScore = (a: Scored, b: Scored) =>
    b.score !== a.score ? b.score - a.score : a.i - b.i;
  const full = scored.filter((s) => s.matched === best).sort(byScore);
  // A longer query whose every word few sections hold ("413 push too large", when a heading reads
  // "a push request over 100 MB") goes on to the sections missing one word, after every full match:
  // the reader's words are rarely the docs' own, and one stray word shouldn't hide the page.
  const near =
    ws.length >= NEAR_WORDS && full.length < NEAR_BELOW
      ? scored.filter((s) => s.matched === best - 1).sort(byScore)
      : [];
  const pool = [...full, ...near];
  // At most three sections of one page, so one long page doesn't fill the list.
  const perPage = new Map<number, number>();
  const hits: Hit[] = [];
  for (const s of pool) {
    const n = perPage.get(s.r.p) ?? 0;
    if (n >= 3) continue;
    perPage.set(s.r.p, n + 1);
    if (hits.length < limit) {
      const page = index.pages[s.r.p]!;
      hits.push({
        href: page.href + (s.r.a === "" ? "" : `#${s.r.a}`),
        page: page.title,
        section: page.section,
        heading: s.r.h,
        snippet: snippet(s.r.t, foldOf(s.i).text, pats),
        score: s.score,
      });
    }
  }
  return {
    hits,
    total: [...perPage.values()].reduce((a, b) => a + b, 0),
    partial: partial && hits.length > 0,
  };
}

/** The best match of the pattern in a text: 1 whole word, 0.5 a prefix, 0 none. */
function test(p: Pattern, s: string): number {
  if (!s.includes(p.has)) return 0;
  p.re.lastIndex = 0;
  let best = 0;
  for (let m = p.re.exec(s); m !== null && best < 1; m = p.re.exec(s))
    best = Math.max(best, weight(p, m[1]!));
  return best;
}

/** Matches in a text, each weighed as in test(), the first `max` of them. */
function count(p: Pattern, s: string, max: number): number {
  if (!s.includes(p.has)) return 0;
  p.re.lastIndex = 0;
  let n = 0;
  let sum = 0;
  for (let m = p.re.exec(s); m !== null && n < max; m = p.re.exec(s), n++)
    sum += weight(p, m[1]!);
  return sum;
}

/** About 180 characters around the first match, cut at word boundaries, matches marked. */
function snippet(
  text: string,
  foldedText: string,
  patterns: Pattern[],
): [string, boolean][] {
  const pats = patterns.map((p) => p.re);
  // Folding keeps lengths for the Latin text the docs are written in; if it didn't, don't mark.
  const aligned = foldedText.length === text.length;
  let first = -1;
  for (const p of pats) {
    p.lastIndex = 0;
    const m = p.exec(foldedText);
    if (m !== null) {
      const at = m.index + m[0].length - m[1]!.length;
      if (first < 0 || at < first) first = at;
    }
  }
  const width = 180;
  let start = Math.max(0, (first < 0 ? 0 : first) - 60);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space >= 0) start = space + 1;
  }
  let end = Math.min(text.length, start + width);
  if (end < text.length)
    end = text.lastIndexOf(" ", end) > start ? text.lastIndexOf(" ", end) : end;
  const lead = start > 0 ? "… " : "";
  const tail = end < text.length ? " …" : "";
  if (!aligned) return [[lead + text.slice(start, end) + tail, false]];
  // Mark every match in the window.
  const marks: [number, number][] = [];
  for (const p of pats) {
    p.lastIndex = 0;
    const win = foldedText.slice(start, end);
    for (const m of win.matchAll(p)) {
      const at = start + m.index + m[0].length - m[1]!.length;
      marks.push([at, at + m[1]!.length]);
    }
  }
  marks.sort((a, b) => a[0] - b[0]);
  const out: [string, boolean][] = [];
  let at = start;
  if (lead !== "") out.push([lead, false]);
  for (const [a, b] of marks) {
    if (a < at) continue;
    if (a > at) out.push([text.slice(at, a), false]);
    out.push([text.slice(a, b), true]);
    at = b;
  }
  if (at < end) out.push([text.slice(at, end), false]);
  if (tail !== "") out.push([tail, false]);
  return out;
}
