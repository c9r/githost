// The references a text makes to issues and pull requests, `#n` and `owner/name#n`, and the words that
// make each: what a write records (issues-xref.ts), what a commit closes, and the sentence a timeline
// quotes, read from the text as it stands. Pure: text in, references out.

/** The most other repositories' issues one body tells (the gateway's MAX_FOREIGN_REFS). */
const MAX_CROSS_REFS = 3;

/** The most of this repository's issues one body is recorded on (the gateway's MAX_REFS). */
const MAX_OWN_REFS = 20;

/** `#n` standing alone: not inside a word, a path, a URL or an HTML entity. */
const OWN_REF = /(?<![\w/#&@.-])#([1-9]\d{0,8})\b/g;

/**
 * `owner/name#n`, not inside a word, a path or a URL: GitHub's login (alphanumerics and inner
 * hyphens, at most 39) and repository name characters, and a number from 1.
 */
const CROSS_REF =
  /(?<![\w./-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})#([1-9]\d{0,9})(?![\w#])/g;

interface CrossRef {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
  /** The sentence that names it. */
  readonly sentence: string;
}

/** The most characters of the words a cross-reference carries. */
const MAX_SENTENCE = 400;

/** A list item's start: `-`, `*`, `+`, `1.` or `1)`, after any indent. */
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;

/**
 * Where the paragraph around `at` (to `end`) starts and ends in `text`: between blank lines, or in a
 * list, the item that holds it (its wrapped lines too), since each item is its own thought.
 */
function paragraphAt(
  text: string,
  at: number,
  end: number,
): { readonly start: number; readonly stop: number } {
  let start = 0;
  let stop = text.length;
  for (const blank of text.matchAll(/\r?\n[ \t]*\r?\n/g)) {
    if (blank.index + blank[0].length <= at)
      start = blank.index + blank[0].length;
    else if (blank.index >= end) {
      stop = blank.index;
      break;
    }
  }
  const lines = [start];
  for (
    let i = text.indexOf("\n", start);
    i !== -1 && i < stop;
    i = text.indexOf("\n", i + 1)
  )
    lines.push(i + 1);
  const items = lines.filter((i) => LIST_ITEM.test(text.slice(i, stop)));
  const mine = items.filter((i) => i <= at).at(-1);
  const next = items.find((i) => i > at);
  return { start: mine ?? start, stop: next === undefined ? stop : next - 1 };
}

/** Where the sentence holding `[from, to)` starts and ends, within `[lo, hi)`. */
function sentenceBounds(
  text: string,
  from: number,
  to: number,
  lo: number,
  hi: number,
): { readonly start: number; readonly stop: number } {
  const before = text.slice(lo, from);
  const start =
    lo +
    Math.max(
      before.lastIndexOf("\n"),
      ...[". ", "! ", "? "].map((p) => {
        const i = before.lastIndexOf(p);
        return i === -1 ? -1 : i + 1;
      }),
    ) +
    1;
  const after = text.slice(to, hi);
  const stops = ["\n", ". ", "! ", "? "]
    .map((p) => after.indexOf(p))
    .filter((i) => i !== -1);
  const stop = stops.length === 0 ? hi : to + Math.min(...stops) + 1;
  return { start, stop };
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The words of `text` that name the reference at `at` (to `end`), on one line, so whoever reads the
 * reference reads why: its paragraph (or list item) when that fits in MAX_SENTENCE, else the
 * sentence before it with the one that names it, else that sentence alone, cut around the reference.
 * People write "The same goes for #1." after the sentence that says what; the sentence alone drops it.
 */
function sentenceAt(
  text: string,
  /** `text` as prose() reads it, the same length: where its paragraphs and sentences end. */
  plain: string,
  at: number,
  end: number,
): string {
  const para = paragraphAt(plain, at, end);
  const whole = oneLine(text.slice(para.start, para.stop));
  if (whole.length <= MAX_SENTENCE) return whole;
  const own = sentenceBounds(plain, at, end, para.start, para.stop);
  if (own.start > para.start) {
    const prev = sentenceBounds(
      plain,
      own.start - 1,
      own.start - 1,
      para.start,
      own.start,
    );
    const two = oneLine(text.slice(prev.start, own.stop));
    if (two.length <= MAX_SENTENCE) return two;
  }
  const sentence = oneLine(text.slice(own.start, own.stop));
  if (sentence.length <= MAX_SENTENCE) return sentence;
  // Too long: the reference, with as much on each side as fits.
  const ref = oneLine(text.slice(own.start, at)).length;
  const from = Math.max(
    0,
    Math.min(ref - MAX_SENTENCE / 2, sentence.length - MAX_SENTENCE),
  );
  return (
    (from > 0 ? "…" : "") +
    sentence.slice(from, from + MAX_SENTENCE - 2).trim() +
    "…"
  );
}

/** One of this repository's issues a body names, with the sentence that names it. */
interface OwnRef {
  readonly number: number;
  readonly sentence: string;
}

/**
 * Text outside code: fenced blocks and inline spans don't count, as GitHub doesn't link them. Each
 * is blanked to as many characters, so a place in it is the same place in `text`, whose words are
 * quoted; a fenced block blanks to a blank line, which ends the paragraph before it.
 */
function prose(text: string): string {
  const block = (code: string): string =>
    code.length < 2 ? " " : "\n" + " ".repeat(code.length - 2) + "\n";
  const span = (code: string): string => " ".repeat(code.length);
  return text.replace(/```[\s\S]*?(```|$)/g, block).replace(/`[^`\n]*`/g, span);
}

/** The issues of this repository `text` names as `#n`, once each, in order, at most MAX_OWN_REFS. */
function ownRefsOf(text: string): OwnRef[] {
  const plain = prose(text);
  const out = new Map<number, string>();
  for (const m of plain.matchAll(OWN_REF)) {
    const n = Number(m[1]);
    if (!out.has(n))
      out.set(n, sentenceAt(text, plain, m.index, m.index + m[0].length));
    if (out.size === MAX_OWN_REFS) break;
  }
  return [...out].map(([number, sentence]) => ({ number, sentence }));
}

/**
 * The distinct `owner/name#n` references in `text`, in order, at most MAX_CROSS_REFS. */
function crossRefsOf(text: string): CrossRef[] {
  const seen = new Set<string>();
  const out: CrossRef[] = [];
  const plain = prose(text);
  for (const m of plain.matchAll(CROSS_REF)) {
    const [, owner = "", name = "", n = ""] = m;
    const number = Number(n);
    if (!Number.isSafeInteger(number)) continue;
    const key = (owner + "/" + name).toLowerCase() + "#" + n;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      owner,
      name,
      number,
      sentence: sentenceAt(text, plain, m.index, m.index + m[0].length),
    });
    if (out.length === MAX_CROSS_REFS) break;
  }
  return out;
}

/**
 * The words of `text` that name issue `number` of the repository it was written in, as `#n`; undefined
 * when nothing in it does. `owner/name#n` isn't read as one: a repository doesn't hold its owner's
 * login, so it can't tell its own name in full from another's, whose #n is another issue.
 */
function sentenceNaming(text: string, number: number): string | undefined {
  const plain = prose(text);
  for (const m of plain.matchAll(OWN_REF))
    if (Number(m[1]) === number)
      return sentenceAt(text, plain, m.index, m.index + m[0].length);
  return undefined;
}

export type { CrossRef };
export { crossRefsOf, ownRefsOf, prose, sentenceNaming };
