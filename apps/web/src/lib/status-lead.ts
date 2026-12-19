// Where a status's point ends, so a list of statuses can set that much strong and be read by running
// an eye down it. The words are never changed: this only says how far the strong part goes.

/** A lead longer than this would shout, three lines or so on a wide page: none is set strong. */
const LEAD_MAX = 200;
/** Shorter than this, a part before a colon or semicolon is a label ("Done:"), not the point. */
const CLAUSE_MIN = 30;

/** Words that end in a stop without ending a sentence. */
const ABBREVIATION =
  /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|no|dr|mr|mrs|ms|st|fig|sec)\.$/i;

/**
 * How many characters of `text` are its lead: its first sentence, or its first line when that's
 * shorter. 0 for none: it opens with a list, a quote or code, or its first sentence runs on too long
 * and has no clause to stop at. A stop ends a sentence only before a space and something that can
 * open the next one, so "v2.1 is out", "e.g. this" and a link with dots in it don't.
 */
export function leadEnd(text: string): number {
  const start = text.length - text.trimStart().length;
  // A list, a quote or a fence: no one line of it is the point.
  if (/^(?:[-*+•]\s|\d+[.)]\s|>|```|~~~)/.test(text.slice(start))) return 0;
  const eol = text.indexOf("\n", start);
  const line = text.slice(0, eol === -1 ? text.length : eol);
  let end = line.trimEnd().length;
  for (const m of line.matchAll(
    /[.!?…]["'”’)\]]*(?=\s+["'“‘([#@]?[\p{Lu}\p{N}#@])/gu,
  )) {
    const at = m.index + m[0].length;
    if (ABBREVIATION.test(line.slice(0, m.index + 1))) continue;
    end = at;
    break;
  }
  if (end - start <= LEAD_MAX) return end;
  // One long sentence: as far as a clause that stands by itself.
  for (const m of line
    .slice(0, start + LEAD_MAX)
    .matchAll(/[:;](?=\s)|\s[–—](?=\s)/g))
    if (m.index - start >= CLAUSE_MIN) return m.index + m[0].trimEnd().length;
  return 0;
}
