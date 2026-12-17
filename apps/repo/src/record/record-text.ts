// Record files as text: front matter read the way the engine reads it (crates/engine record/issues.rs
// front_matter), and written line for line (keys a write sets change; every other line passes
// through). Ported from the gateway's repo/front-matter.ts, conversations/shape.ts and repo/record.ts.
import type * as Record_ from "./record.ts";

type Front = Record_.Front;
/** A value as the engine's front-matter reader reads it back (issues.rs front_matter): plain, or in quotes where it would be misread. */
function yamlValue(v: string): string {
  return /^[|>{&*![\]"'#%@`-]|^\s|\s$|^$/.test(v) || v.startsWith("- ")
    ? `"${v}"`
    : v;
}
/** A file's front matter: where it ends, and its lines. Null without one (issues.rs front_matter's rule). */
function frontOf(
  text: string,
): { open: number; end: number; lines: string[] } | null {
  const open = text.startsWith("---\n")
    ? 4
    : text.startsWith("---\r\n")
      ? 5
      : -1;
  if (open < 0) return null;
  const rest = text.slice(open);
  const end = rest.startsWith("---")
    ? 0
    : rest.indexOf("\n---") >= 0
      ? rest.indexOf("\n---") + 1
      : -1;
  if (end < 0) return null;
  return {
    open,
    end: open + end,
    lines: rest
      .slice(0, end)
      .split("\n")
      .filter((l, i, all) => i < all.length - 1 || l !== ""),
  };
}
const unquote = (v: string) =>
  v.length >= 2 &&
  ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))
    ? v.slice(1, -1)
    : v;
/** A front-matter line's key: the text before its first colon, if it has one. */
const keyOf = (l: string): string | undefined => {
  const at = l.indexOf(":");
  return at < 0 ? undefined : l.slice(0, at).trim();
};
/** A top-level key's value: a string, a list, or undefined; as the engine reads it. */
function frontValue(
  lines: string[],
  key: string,
): string | string[] | undefined {
  const i = lines.findIndex((l) => !/^\s/.test(l) && keyOf(l) === key);
  const line = lines[i];
  if (line === undefined) return undefined;
  const v = line.slice(line.indexOf(":") + 1).trim();
  if (v.startsWith("[") && v.endsWith("]"))
    return v
      .slice(1, -1)
      .split(",")
      .map((x) => unquote(x.trim()))
      .filter((x) => x !== "");
  if (v !== "") return unquote(v);
  const items: string[] = [];
  for (const l of lines.slice(i + 1)) {
    const item = /^(?:\s+|)- (.*)$/.exec(l.trimEnd())?.[1];
    if (item === undefined || !(l.startsWith(" ") || l.startsWith("-"))) break;
    items.push(unquote(item.trim()));
  }
  return items;
}
/** The lines with top-level `keys` (and any list or nested lines under them) removed. */
function withoutKeys(lines: string[], keys: string[]): string[] {
  const out: string[] = [];
  let dropping = false;
  for (const l of lines) {
    const top = !/^\s/.test(l) && !l.startsWith("- ");
    if (top) {
      const k = keyOf(l);
      dropping = k !== undefined && keys.includes(k);
    }
    if (!dropping) out.push(l);
  }
  return out;
}

/** A title as a file name: lowercase words joined by hyphens, at most 60 characters. */
function slug(title: string): string {
  const s = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return s === "" ? "issue" : s;
}

/**
 * README, which describes its folder, and names agents read as instructions: on a disk that ignores
 * case, `claude.md` is CLAUDE.md. Kept so that one who can push doesn't write such a file by
 * accident. It's no guard against one who can't: datedStem is.
 */
const READ_AS_INSTRUCTIONS: ReadonlySet<string> = new Set([
  "agent",
  "agents",
  "claude",
  "gemini",
  "qwen",
  "readme",
  "skill",
  "warp",
]);

/** A new issue file's name for its title. */
function slugOf(title: string): string {
  const s = slug(title);
  return READ_AS_INSTRUCTIONS.has(s) ? s + "-issue" : s;
}

/** The `n`th name tried for a new file (`-2`, `-3` … when the plain one is taken). */
const nth = (stem: string, n: number) => `${n > 1 ? `${stem}-${n}` : stem}.md`;

/** A new issue's path in `dir`, the `n`th try: `stem` is slugOf its title, or datedStem. */
const issuePath = (dir: string, stem: string, n: number): string =>
  `${dir}/${nth(stem, n)}`;

const dateOf = (at: Date): string => at.toISOString().slice(0, 10);

/**
 * The name of a file githost commits for someone who can't push: the date, then the title's slug.
 * Agents read some files as instructions by their name alone (CLAUDE.md, AGENTS.md, and the next
 * tool's), so a name its writer could choose would put their words there. None begins with a date.
 */
const datedStem = (title: string, at: Date): string =>
  `${dateOf(at)}-${slug(title)}`;

/** A comment's path beside `issue` (`issues/x.md` → `issues/x/<date>-<login>.md`), the `n`th try. */
function commentPath(
  issue: string,
  login: string,
  at: Date,
  n: number,
): string {
  const date = dateOf(at);
  const clean = login
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const who = clean !== "" ? clean : "someone";
  return `${issue.replace(/\.md$/, "")}/${nth(`${date}-${who}`, n)}`;
}

/** A list or a value as a front-matter line's value, as the engine reads it back. */
const valueOf = (v: string | string[]): string =>
  typeof v === "string"
    ? yamlValue(oneLine(v))
    : `[${v.map((x) => yamlValue(oneLine(x))).join(", ")}]`;

/** A control character (C0, DEL, C1) or a Unicode line or paragraph separator: what breaks a line. */
const breaks = (c: number): boolean =>
  c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;

/**
 * A value on one line: a break in it would start lines of its own, front matter's or the text's. Each run
 * of breaking characters becomes one space.
 */
function oneLine(v: string): string {
  let out = "";
  let gap = false;
  for (const ch of v) {
    if (breaks(ch.codePointAt(0) ?? 0)) {
      if (!gap) out += " ";
      gap = true;
    } else {
      out += ch;
      gap = false;
    }
  }
  return out;
}

const ensureNewline = (s: string) => (s.endsWith("\n") ? s : `${s}\n`);

/**
 * A comment file: the Markdown as written, no front matter (who and when are the commit's). Text that
 * opens as front matter would (`---`) opens with Markdown's other rule (`***`), so a comment can't
 * carry lines that read as the file's own, such as someone else's name as its author.
 */
const commentText = (markdown: string): string =>
  ensureNewline(markdown.trim().replace(/^---(?=[ \t]*(?:\r?\n|$))/, "***"));

/** A new issue file: front matter for the keys given (none when all are empty), the title, the body. */
function issueText(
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
function withFront(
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
function frontFirst(text: string, key: string): string | undefined {
  const v = frontValue(frontOf(text)?.lines ?? [], key);
  return typeof v === "string" ? v : v?.[0];
}

const FRONT_KEYS = 50;
const VALUE_CHARS = 500;
const BODY_BYTES = 16 * 1024;

/** record.rs `truncate`: at most `n` characters, with "…" when cut. */
function truncateChars(s: string, n: number): string {
  // Code points, as Rust's chars are (not grapheme clusters).
  const cs = Array.from(s);
  return cs.length > n ? `${cs.slice(0, n).join("")}…` : s;
}
const unquoted = (s: string): string =>
  s.length >= 2 &&
  ((s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")))
    ? s.slice(1, -1)
    : s;

/**
 * A file's front matter and the rest, read exactly as issues.rs `front_matter` reads it: top-level
 * strings, `[a, b]` and `- item` lists; nested maps, inline maps and block scalars skipped; at most
 * FRONT_KEYS keys of VALUE_CHARS characters; a bare key with no items an empty list, unless
 * indented lines under it make it a map (skipped).
 */
function frontMatter(text: string): { front: Front; body: string } {
  const out: Record<string, string | string[]> = {};
  const rest = text.startsWith("---\n")
    ? text.slice(4)
    : text.startsWith("---\r\n")
      ? text.slice(5)
      : undefined;
  if (rest === undefined) return { front: {}, body: text };
  const found = rest.indexOf("\n---");
  const end = found >= 0 ? found + 1 : rest.startsWith("---") ? 0 : -1;
  if (end < 0) return { front: {}, body: text };
  const nl = rest.indexOf("\n", end);
  const bodyAt = nl < 0 ? rest.length : nl + 1;
  let listKey: string | undefined;
  const lines = rest.slice(0, end).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const l = line.trimEnd();
    if (l.trim() === "" || l.trimStart().startsWith("#")) continue;
    const start = l.trimStart();
    if (start.startsWith("- ") && (l.startsWith(" ") || l.startsWith("-"))) {
      const list = listKey === undefined ? undefined : out[listKey];
      if (Array.isArray(list))
        list.push(truncateChars(unquoted(start.slice(2).trim()), VALUE_CHARS));
      continue;
    }
    if (l.startsWith(" ") || l.startsWith("\t")) {
      // Nested: not ours, and a bare key above it opened a map, not an empty list.
      const open = listKey === undefined ? undefined : out[listKey];
      if (listKey !== undefined && Array.isArray(open) && open.length === 0)
        delete out[listKey];
      listKey = undefined;
      continue;
    }
    listKey = undefined;
    const at = l.indexOf(":");
    if (at < 0) continue;
    const k = l.slice(0, at).trim();
    const v = l.slice(at + 1).trim();
    if (k === "" || Object.keys(out).length >= FRONT_KEYS) continue;
    if (v === "") {
      out[k] = [];
      listKey = k;
    } else if (v.startsWith("[") && v.endsWith("]")) {
      out[k] = v
        .slice(1, -1)
        .split(",")
        .map((x) => unquoted(x.trim()))
        .filter((x) => x !== "")
        .map((x) => truncateChars(x, VALUE_CHARS));
    } else if (!"|>{&*!".includes(v.charAt(0))) {
      out[k] = truncateChars(unquoted(v), VALUE_CHARS);
    }
  }
  // A key with no value and no items under it is kept as an empty list (issues.rs).
  return { front: out, body: rest.slice(Math.min(bodyAt, rest.length)) };
}

/** issues.rs `title`: `title`, else the first heading, else the file name without `.md`. */
function titleOf(front: Front, body: string, path: string): string {
  const t = front["title"];
  const heading = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("#"))
    ?.replace(/^#+/, "")
    .trim();
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
  return truncateChars(
    typeof t === "string"
      ? t
      : heading !== undefined && heading !== ""
        ? heading
        : name,
    VALUE_CHARS,
  );
}

/** issues.rs `body`: the text after the front matter, at most BODY_BYTES, and whether it was cut. */
function bodyOf(text: string): { body: string; cut: boolean } {
  const body = frontMatter(text).body;
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= BODY_BYTES) return { body, cut: false };
  // A cut inside a character drops it, as floor_char_boundary does.
  return {
    body: new TextDecoder()
      .decode(bytes.slice(0, BODY_BYTES))
      .replace(/�$/, ""),
    cut: true,
  };
}

/** A commit githost made on someone's behalf, and the index files it wrote. */

/** An unticked checklist item: its list marker, and its text. */
const UNTICKED = /^(\s*(?:[-*+]|\d+[.)])\s+)\[ \]\s+(.*?)\s*$/;
/** A fenced code block's opening or closing line. */
const FENCE = /^\s{0,3}(```|~~~)/;

/** Text as a Markdown link's text: brackets and backslashes escaped. */
const linkText = (s: string): string => s.replace(/[\\[\]]/g, (c) => "\\" + c);

/**
 * `text` from `start` on with its first unticked checklist item reading `item` (`- [ ] item`,
 * compared trimmed) made a plain list item reading `as(item)`: no box, as the child it names carries
 * its own state. Fenced code is skipped. Undefined when there's no such item.
 */
function replaceItem(
  text: string,
  start: number,
  item: string,
  as: (item: string) => string,
): string | undefined {
  const lines = text.slice(start).split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (FENCE.test(l)) fenced = !fenced;
    if (fenced) continue;
    const m = UNTICKED.exec(l);
    if (m === null || m[2] !== item.trim()) continue;
    lines[i] = (m[1] ?? "") + as(m[2]) + (l.endsWith("\r") ? "\r" : "");
    return text.slice(0, start) + lines.join("\n");
  }
  return undefined;
}

/** An issue file's item made a link to its child's file, `- [item](href)`; front matter is skipped. */
function linkItem(
  text: string,
  item: string,
  href: string,
): string | undefined {
  return replaceItem(
    text,
    frontOf(text)?.end ?? 0,
    item,
    (words) => "[" + linkText(words) + "](" + encodeURI(href) + ")",
  );
}

/** An issue's item naming the issue it became: `- item (#12)`, which renders as a link to it. */
function numberItem(
  body: string,
  item: string,
  number: number,
): string | undefined {
  return replaceItem(
    body,
    0,
    item,
    (words) => words + " (#" + String(number) + ")",
  );
}

export type { Front };
export {
  yamlValue,
  frontOf,
  frontValue,
  withoutKeys,
  linkItem,
  numberItem,
  slugOf,
  datedStem,
  issuePath,
  commentPath,
  commentText,
  issueText,
  withFront,
  frontFirst,
  frontMatter,
  titleOf,
  bodyOf,
};
