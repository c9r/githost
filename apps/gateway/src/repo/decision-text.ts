// A decision file's body read for its parts (docs/api/record.md "Decisions"): the title (the first
// "# " line), the intro (the question and its reasons, before the first "## "), and one section per
// option ("## <option>", what choosing it means). The web's decision page and the show_decision
// view both lay a decision out from these, so the two read the same file the same way.

/** A decision body's parts. `intro` is its first paragraph only: the reason, in a sentence or few. */
export interface DecisionText {
  intro: string | undefined;
  /** Each "## " section's first sentence, keyed by its heading as written. */
  sections: Map<string, string>;
}

/** Markdown's inline marks taken out, so a sentence reads as text: links keep their words. */
export function plain(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_](\S(?:.*?\S)?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first sentence of a paragraph: up to the first ".", "!" or "?" followed by a space. */
export function firstSentence(text: string): string {
  const m = /^.*?[.!?](?=\s|$)/.exec(text);
  return m !== null ? m[0] : text;
}

/** A block's first paragraph, or undefined if the block doesn't open with one (a list, a table, code…). */
function firstParagraph(lines: readonly string[]): string | undefined {
  const start = lines.findIndex((l) => l.trim() !== "");
  if (start === -1) return undefined;
  const rest = lines.slice(start);
  const blank = rest.findIndex((l) => l.trim() === "");
  const para = blank === -1 ? rest : rest.slice(0, blank);
  const [head] = para;
  if (head === undefined || /^\s*([-*+>|#]|\d+[.)]\s|```|~~~|<)/.test(head))
    return undefined;
  const text = plain(para.join(" "));
  return text !== "" ? text : undefined;
}

/** The parts of a decision's body (front matter already taken off, as the API's `body` is). */
export function decisionText(body: string): DecisionText {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let fence = false;
  const heads: { at: number; level: number; text: string }[] = [];
  lines.forEach((l, at) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = fence ? null : /^(#{1,2})\s+(.*?)\s*#*\s*$/.exec(l);
    const [, marks, text] = m ?? [];
    if (marks !== undefined && text !== undefined)
      heads.push({ at, level: marks.length, text });
  });
  const title = heads.find((h) => h.level === 1);
  const firstSection = heads.find((h) => h.level === 2);
  const introStart =
    title !== undefined &&
    (firstSection === undefined || title.at < firstSection.at)
      ? title.at + 1
      : 0;
  const introEnd = firstSection?.at ?? lines.length;
  const sections = new Map<string, string>();
  const secs = heads.filter((h) => h.level === 2);
  secs.forEach((h, i) => {
    const end = secs[i + 1]?.at ?? lines.length;
    const p = firstParagraph(lines.slice(h.at + 1, end));
    if (p !== undefined && !sections.has(h.text))
      sections.set(h.text, firstSentence(p));
  });
  return { intro: firstParagraph(lines.slice(introStart, introEnd)), sections };
}

/** What choosing `option` means, from its section: matched as written, then ignoring case and code marks. */
export function consequence(
  text: DecisionText,
  option: string,
): string | undefined {
  const exact = text.sections.get(option);
  if (exact !== undefined) return exact;
  const key = (s: string) => plain(s).toLowerCase();
  for (const [head, sentence] of text.sections)
    if (key(head) === key(option)) return sentence;
  return undefined;
}
