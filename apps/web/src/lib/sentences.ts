// Text cut where it reads as finished: no imports, so Node tests it directly.

/**
 * A status line as whole sentences: the summary reads its paragraph's first source line, which a
 * soft wrap can end mid-sentence ("The front page's tiles are"). Cut back to the last sentence that
 * ends, or, with none, say it goes on.
 */
export function wholeSentences(line: string): string {
  const t = line.trim();
  if (/[.!?:…)"”’]$/.test(t)) return t;
  const end = Math.max(...[". ", "! ", "? "].map((s) => t.lastIndexOf(s)));
  return end > 0 ? t.slice(0, end + 1) : `${t}…`;
}
