/**
 * Convert to issue on an issue file's page: each unticked checklist line in its rendered text gets
 * a small form that posts the line, as written, to promote (docs/api/record.md), which makes it a
 * child issue. The engine renders the Markdown, so the lines are read from the text as written and
 * paired, in order, with the unticked boxes in the HTML. When the two don't pair one for one (a
 * list in a quote, a truncated text), no line gets a form: never a form on the wrong line.
 */

/** The unticked checklist items in Markdown as written, in order: their text, trimmed. Lines in fenced code aren't items. */
export function uncheckedItems(markdown: string): string[] {
  const items: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (f !== undefined) {
      if (fence === undefined) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const m = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\[ \]\s+(.*\S)\s*$/.exec(line);
    if (m?.[1] !== undefined) items.push(m[1].trim());
  }
  return items;
}

const UNTICKED = '<input type="checkbox" disabled="">';

const attr = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/**
 * `html` with `form(item)` after each unticked box's label, paired with `items` in order; `html`
 * as it was when the counts differ. `form` returns HTML; the item it gets is as written, unescaped.
 */
export function withConvert(
  html: string,
  items: string[],
  form: (item: string, attrValue: string) => string,
): string {
  const parts = html.split(UNTICKED);
  if (parts.length - 1 !== items.length || items.length === 0) return html;
  let out = parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const rest = parts[i] ?? "";
    const item = items[i - 1] ?? "";
    const end = rest.indexOf("</label>");
    if (end < 0) return html;
    const close = end + "</label>".length;
    out +=
      UNTICKED +
      rest.slice(0, close) +
      form(item, attr(item)) +
      rest.slice(close);
  }
  return out;
}
