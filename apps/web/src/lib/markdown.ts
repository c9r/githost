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
