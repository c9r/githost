// Shape C, written: the one place githost composes issue files and their comments (docs/api/
// record.md "Conversations"). An agent writing these by hand with git gets the same files:
//
//   issues/<slug>.md                    ---\nassignees: [ana]\nlabels: [bug]\n---\n# Title\n\nBody
//   issues/<slug>/<date>-<login>.md     plain Markdown; who and when come from the commit
//
// Front matter beyond the keys a write sets passes through untouched, line for line.
import { frontOf, frontValue, yamlValue } from "../repo/front-matter";

/** A file name's slug for a title: lowercase words joined by hyphens, at most 60 characters. */
export function slugOf(title: string): string {
  const s = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  // A README describes its folder, so an issue is never named one.
  return s === "" || s === "readme" ? `${s === "" ? "" : "readme-"}issue` : s;
}

/** The `n`th name tried for a new file (`-2`, `-3` … when the plain one is taken). */
const nth = (stem: string, n: number) => `${n > 1 ? `${stem}-${n}` : stem}.md`;

/** A new issue's path in `dir`, the `n`th try. */
export const issuePath = (dir: string, title: string, n: number): string =>
  `${dir}/${nth(slugOf(title), n)}`;

/**
 * A comment's path beside `issue` (`issues/x.md` → `issues/x/<date>-<login>.md`), the `n`th try.
 * Names never run out: the first is the day's, the second adds the time to the second
 * (`…-<hhmmss>`), and each later one a random suffix as well (`…-<hhmmss>-<8 hex>`), so a retry
 * after a taken name takes a free one however many comments a login writes a day.
 */
export function commentPath(
  issue: string,
  login: string,
  at: Date,
  n: number,
): string {
  const iso = at.toISOString();
  const date = iso.slice(0, 10);
  const clean = login
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const who = clean !== "" ? clean : "someone";
  const time = iso.slice(11, 19).replaceAll(":", "");
  const stem =
    n <= 1
      ? `${date}-${who}`
      : n === 2
        ? `${date}-${who}-${time}`
        : `${date}-${who}-${time}-${crypto.randomUUID().slice(0, 8)}`;
  return `${issue.replace(/\.md$/, "")}/${stem}.md`;
}

/** A list or a value as a front-matter line's value, as the engine reads it back. */
const valueOf = (v: string | string[]): string =>
  typeof v === "string" ? yamlValue(v) : `[${v.map(yamlValue).join(", ")}]`;

const ensureNewline = (s: string) => (s.endsWith("\n") ? s : `${s}\n`);

/** A comment file: the Markdown as written, no front matter (who and when are the commit's). */
export const commentText = (markdown: string): string =>
  ensureNewline(markdown.trim());

/** A new issue file: front matter for the keys given (none when all are empty), the title, the body. */
export function issueText(
  title: string,
  markdown: string,
  front: Record<string, string | string[] | undefined>,
): string {
  const lines = Object.entries(front)
    .filter(
      (e): e is [string, string | string[]] =>
        e[1] !== undefined && e[1].length > 0,
    )
    .map(([k, v]) => `${k}: ${valueOf(v)}`);
  const head = lines.length > 0 ? `---\n${lines.join("\n")}\n---\n` : "";
  const body = markdown.trim();
  return `${head}# ${title.trim()}\n${body !== "" ? `\n${body}\n` : ""}`;
}

/**
 * `text` with front-matter keys set (a value) or removed (undefined), each in place where it was,
 * new ones at the end; every other line as it was. Adds front matter to a file without any.
 */
export function withFront(
  text: string,
  set: Record<string, string | string[] | undefined>,
): string {
  const front = frontOf(text);
  const lines = front?.lines ?? [];
  const out: string[] = [];
  const done = new Set<string>();
  let skipping = false;
  for (const l of lines) {
    const top = !/^\s/.test(l) && !l.startsWith("- ");
    if (top) {
      const k = l.includes(":") ? l.slice(0, l.indexOf(":")).trim() : undefined;
      skipping = k !== undefined && k in set;
      if (skipping && k !== undefined && !done.has(k)) {
        done.add(k);
        const v = set[k];
        if (v !== undefined) out.push(`${k}: ${valueOf(v)}`);
      }
    }
    if (!skipping) out.push(l);
  }
  for (const [k, v] of Object.entries(set))
    if (!done.has(k) && v !== undefined) out.push(`${k}: ${valueOf(v)}`);
  if (front === null)
    return out.length > 0 ? `---\n${out.join("\n")}\n---\n${text}` : text;
  return `${text.slice(0, front.open)}${out.length > 0 ? `${out.join("\n")}\n` : ""}${text.slice(front.end)}`;
}

/** A front-matter key's value as the board reads it: a list's first item; undefined without it. */
export function frontFirst(text: string, key: string): string | undefined {
  const v = frontValue(frontOf(text)?.lines ?? [], key);
  return typeof v === "string" ? v : v?.[0];
}

/** An unticked checklist item: its list marker, and its text. */
const UNTICKED = /^(\s*(?:[-*+]|\d+[.)])\s+)\[ \]\s+(.*?)\s*$/;
/** A fenced code block's opening or closing line. */
const FENCE = /^\s{0,3}(```|~~~)/;

/** Text as a Markdown link's text: brackets and backslashes escaped. */
const linkText = (s: string) => s.replace(/[\\[\]]/g, (c) => `\\${c}`);

/**
 * `text` with its first unticked checklist item reading `item` (`- [ ] item`, compared trimmed)
 * made a plain list item linking to `href`: `- [item](href)`, no box, as the child carries its own
 * state (planning DIRECTION §3). Front matter and fenced code are skipped.
 * Undefined when no such item.
 */
export function linkItem(
  text: string,
  item: string,
  href: string,
): string | undefined {
  const front = frontOf(text);
  const start = front?.end ?? 0;
  const lines = text.slice(start).split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (FENCE.test(l)) fenced = !fenced;
    if (fenced) continue;
    const m = UNTICKED.exec(l);
    if (m === null || m[2] !== item.trim()) continue;
    lines[i] = `${m[1] ?? ""}[${linkText(m[2])}](${encodeURI(href)})`;
    return text.slice(0, start) + lines.join("\n");
  }
  return undefined;
}
