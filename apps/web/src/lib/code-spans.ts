// A title's `inline code`, as GitHub draws it in issue and pull request titles: CommonMark's code
// span rule, a run of backticks closed by a run of the same length. The parts stay text, so the page
// escapes them; nothing else in a title is Markdown.

/** A stretch of a title: plain words, or code. */
export interface TitlePart {
  readonly code: boolean;
  readonly text: string;
}

/**
 * `text` split into plain and code parts. A code span's content loses one leading and one trailing
 * space when it has both and isn't all spaces (CommonMark); an unclosed run of backticks is text.
 */
export function codeSpans(text: string): TitlePart[] {
  const out: TitlePart[] = [];
  let plain = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      plain += text[i];
      i++;
      continue;
    }
    let n = 0;
    while (text[i + n] === "`") n++;
    const fence = "`".repeat(n);
    // The closing run: the same length, not part of a longer run.
    let at = text.indexOf(fence, i + n);
    while (at >= 0 && (text[at + n] === "`" || text[at - 1] === "`")) {
      let end = at;
      while (text[end] === "`") end++;
      at = text.indexOf(fence, end);
    }
    if (at < 0) {
      plain += fence;
      i += n;
      continue;
    }
    let code = text.slice(i + n, at);
    if (
      code.length > 1 &&
      code.startsWith(" ") &&
      code.endsWith(" ") &&
      code.trim() !== ""
    )
      code = code.slice(1, -1);
    if (plain !== "") out.push({ code: false, text: plain });
    plain = "";
    out.push({ code: true, text: code });
    i = at + n;
  }
  if (plain !== "") out.push({ code: false, text: plain });
  return out;
}
