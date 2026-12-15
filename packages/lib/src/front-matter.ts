// A decision or issue file's front matter, read and rewritten as the engine reads it (issues.rs
// front_matter): web's decision page and board, and mcp's decision tools, write through this.

/**
 * A decision file's front matter, read and rewritten as the engine reads it (issues.rs
 * front_matter): the MCP tools and the web's decision page both write `decided` through this.
 */

/** A value as the engine's front-matter reader reads it back (issues.rs front_matter): plain, or in quotes where it would be misread. */
export function yamlValue(v: string): string {
  return /^[|>{&*![\]"'#%@`-]|^\s|\s$|^$/.test(v) || v.startsWith("- ")
    ? `"${v}"`
    : v;
}
/** A file's front matter: where it ends, and its lines. Null without one (issues.rs front_matter's rule). */
export function frontOf(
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
export function frontValue(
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
export function withoutKeys(lines: string[], keys: string[]): string[] {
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

/** The longest `because:`: the engine keeps no more of a value (issues.rs VALUE_CHARS). */
export const BECAUSE_MAX = 500;

/** A reason as front matter keeps it: one line, its words as they were given; undefined when blank. */
export function becauseOf(text: string | undefined): string | undefined {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line === "" ? undefined : line;
}

/**
 * The file with its answer set (or, with `decided` undefined, removed: the decision reopens).
 * `because` is the reason in the words of whoever answered; it belongs to this answer, so an
 * earlier answer's goes with it. `reported` marks an answer given in words and recorded by someone else. Refused when the file
 * has no front matter, so it isn't a decision, or when it lists options and the answer isn't one
 * of them (an answer reported in words may be anything).
 */
export function withDecided(
  text: string,
  decided: string | undefined,
  reported = false,
  because?: string,
): { text: string } | { refused: "not a decision" | "not an option" } {
  const front = frontOf(text);
  if (front === null) return { refused: "not a decision" };
  const listed = frontValue(front.lines, "options");
  const options =
    listed === undefined ? [] : Array.isArray(listed) ? listed : [listed];
  if (
    decided !== undefined &&
    !reported &&
    options.length > 0 &&
    !options.includes(decided)
  )
    return { refused: "not an option" };
  const lines = [
    ...withoutKeys(front.lines, ["decided", "because", "reported"]),
    ...(decided !== undefined ? [`decided: ${yamlValue(decided)}`] : []),
    ...(decided !== undefined && because !== undefined
      ? [`because: ${yamlValue(because)}`]
      : []),
    ...(decided !== undefined && reported ? ["reported: true"] : []),
  ];
  return {
    text: `${text.slice(0, front.open)}${lines.join("\n")}\n${text.slice(front.end)}`,
  };
}

/**
 * The file with `for:` set to `logins`: handing the decision to someone else ("Hand to…"), an
 * ordinary edit. Undefined without front matter.
 */
export function withFor(text: string, logins: string[]): string | undefined {
  const front = frontOf(text);
  if (front === null) return undefined;
  const lines = [
    ...withoutKeys(front.lines, ["for"]),
    `for: [${logins.map(yamlValue).join(", ")}]`,
  ];
  return `${text.slice(0, front.open)}${lines.join("\n")}\n${text.slice(front.end)}`;
}

/** A value as a front-matter line writes it: plain, or a list in brackets. */
const valueOf = (v: string | string[] | undefined): string =>
  Array.isArray(v) ? `[${v.map(yamlValue).join(", ")}]` : yamlValue(v ?? "");
/**
 * The file with each of `values` set as a top-level key (a list in brackets): in place where the key is already
 * there (any list under it dropped), else added at the end, so a diff shows only what changed. A
 * board's Move writes its order key and column key this way. Undefined without front matter.
 */
export function withKeys(
  text: string,
  /** A key's new value; null removes the key. */
  values: { [key: string]: string | string[] | null },
): string | undefined {
  const front = frontOf(text);
  if (front === null) return undefined;
  const keys = Object.keys(values);
  const set = new Set<string>();
  const lines: string[] = [];
  let dropping = false;
  for (const l of front.lines) {
    if (!/^\s/.test(l) && !l.startsWith("- ")) {
      const k = keyOf(l);
      dropping = k !== undefined && keys.includes(k);
      if (k !== undefined && dropping && !set.has(k)) {
        set.add(k);
        const v = values[k];
        if (v !== null && v !== undefined) lines.push(`${k}: ${valueOf(v)}`);
      }
    }
    if (!dropping) lines.push(l);
  }
  for (const k of keys) {
    const v = values[k];
    if (!set.has(k) && v !== null && v !== undefined)
      lines.push(`${k}: ${valueOf(v)}`);
  }
  return `${text.slice(0, front.open)}${lines.join("\n")}\n${text.slice(front.end)}`;
}

/**
 * The file with `note` added under its "## Feedback" section (made at the end when there's none).
 * The note carries no name or date: the commit says who and when. The decision stays open.
 */
export function withFeedback(text: string, note: string): string {
  const body = text.endsWith("\n") ? text : `${text}\n`;
  const entry = `${note.trim()}\n`;
  const head = /^## Feedback[ \t]*$/m.exec(body);
  if (head === null) return `${body}\n## Feedback\n\n${entry}`;
  // The section ends at the next heading of its level or higher, else at the end of the file.
  const from = head.index + head[0].length;
  const next = /^#{1,2} /m.exec(body.slice(from));
  const end = next === null ? body.length : from + next.index;
  const before = body.slice(0, end).replace(/\n*$/, "\n");
  return `${before}\n${entry}${next === null ? "" : `\n${body.slice(end)}`}`;
}
