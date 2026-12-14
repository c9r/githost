/** A comment body split into paragraphs, fenced code and ```suggestion blocks (no HTML). */
export type BodyPart =
  | { k: "text"; text: string }
  | { k: "code"; text: string; lang: string }
  | { k: "suggestion"; lines: string[] };

/** Where a suggestion block stood in a body's HTML (apps/gateway/src/bodies.ts has the same). */
export const SUGGESTION_MARK = "<!--githost:suggestion-->";

export function splitBody(text: string): BodyPart[] {
  const out: BodyPart[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let para: string[] = [];
  const flush = () => {
    const t = para.join("\n").trim();
    if (t !== "") out.push({ k: "text", text: t });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(lines[i]!);
    if (fence === null) {
      if (lines[i]!.trim() === "") flush();
      else para.push(lines[i]!);
      continue;
    }
    flush();
    const close = fence[1]!;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trim().startsWith(close))
      body.push(lines[j++]!);
    i = j;
    if (fence[2] === "suggestion") out.push({ k: "suggestion", lines: body });
    else out.push({ k: "code", text: body.join("\n"), lang: fence[2] ?? "" });
  }
  flush();
  return out;
}

export const hasSuggestion = (text: string | null | undefined) =>
  text !== null &&
  text !== undefined &&
  text !== "" &&
  splitBody(text).some((p) => p.k === "suggestion");

export type Inline =
  | { k: "text"; text: string }
  | { k: "code"; text: string }
  | { k: "ref"; text: string; n: number }
  | { k: "mention"; text: string; login: string };

/** Inline `code`, #123 references and @name mentions in a paragraph; the rest stays text. */
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  const re =
    /`([^`\n]+)`|(?<![\w&])#(\d+)\b|(?<![\w.])@([A-Za-z0-9][\w.-]*[\w])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last)
      out.push({ k: "text", text: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ k: "code", text: m[1] });
    else if (m[2] !== undefined)
      out.push({ k: "ref", text: m[0], n: Number(m[2]) });
    else out.push({ k: "mention", text: m[0], login: m[3]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ k: "text", text: text.slice(last) });
  return out;
}

/**
 * Text wrapped by hand at a column (as agents and editors write it) as its paragraphs: a line
 * break inside a paragraph is a space, as in Markdown, so the words reflow to the reader's width.
 * A break stays where the next line starts a list item, a quote, a heading or a table row, where
 * the line ends in two spaces or a backslash (Markdown's hard break), and inside fenced code.
 */
export function unwrap(text: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const f = /^\s*(```+|~~~+)/.exec(line)?.[1];
    const prev = out.at(-1);
    if (fence !== undefined) {
      if (f !== undefined && f.startsWith(fence)) fence = undefined;
      out.push(line);
    } else if (f !== undefined) {
      fence = f;
      out.push(line);
    } else if (
      prev !== undefined &&
      prev.trim() !== "" &&
      line.trim() !== "" &&
      !/^\s*(```|~~~)/.test(prev) &&
      !/( {2}|\\)$/.test(prev) &&
      !/^\s*([-*+]\s|\d+[.)]\s|>|#|\|)/.test(line)
    )
      out[out.length - 1] = `${prev.trimEnd()} ${line.trim()}`;
    else out.push(line);
  }
  return out.join("\n");
}
