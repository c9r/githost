// The fact stores' tokenizer, in TypeScript: FTS5's `unicode61 remove_diacritics 2`, which
// migrations/facts/0002 pins. Two uses need the same tokens FTS5 makes: the writer's per-row token
// counts (the stores' `fts_stats`), and search's root, which scores candidates with global BM25 from
// their text (notebooks/search-ranking.md, "Reads"). The tables come from SQLite itself
// (scripts/tokens-table.ts), and test/tokens.test.ts holds them to it on every codepoint.

import { FOLD_RUNS, TOKEN_RANGES } from "./tokens-table.ts";

/** Whether codepoint `c` is inside a token (FTS5's categories L*, N* and Co, and diacritics). */
function isToken(c: number): boolean {
  let lo = 0;
  let hi = TOKEN_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = TOKEN_RANGES[mid];
    if (range === undefined) return false;
    if (c < range[0]) hi = mid - 1;
    else if (c > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** A token codepoint folded: lowercased, its diacritics removed; null where FTS5 drops it. */
function fold(c: number): number | null {
  if (c < 0x80) return c >= 0x41 && c <= 0x5a ? c + 32 : c;
  let lo = 0;
  let hi = FOLD_RUNS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const run = FOLD_RUNS[mid];
    if (run === undefined) return c;
    const [first, last, stride, delta] = run;
    if (c < first) hi = mid - 1;
    else if (c > last) lo = mid + 1;
    else if ((c - first) % stride !== 0) return c;
    else return delta === null ? null : c + delta;
  }
  return c;
}

/**
 * `text`'s tokens as a fact store's FTS5 index makes them, in order. A token whose codepoints all
 * fold away (a run of lone diacritics) is no token, as in FTS5.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let token = "";
  let open = false;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c === undefined || !isToken(c)) {
      if (open && token !== "") out.push(token);
      token = "";
      open = false;
      continue;
    }
    open = true;
    const f = fold(c);
    if (f !== null) token += String.fromCodePoint(f);
  }
  if (open && token !== "") out.push(token);
  return out;
}

/** How many tokens `text` holds in a fact store's index; 0 for none. */
export function tokenCount(text: string | null | undefined): number {
  return text === null || text === undefined ? 0 : tokenize(text).length;
}
