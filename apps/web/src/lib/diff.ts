export type DiffLine =
  | { t: "hunk"; text: string }
  | {
      t: "ctx" | "add" | "del";
      old: number | null;
      new: number | null;
      text: string;
    }
  | { t: "meta"; text: string };

/** Parse a unified diff's hunks (no file headers) into numbered lines. */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0;
  let n = 0;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h !== null) {
      o = Number(h[1]);
      n = Number(h[2]);
      out.push({ t: "hunk", text: line });
    } else if (line.startsWith("+"))
      out.push({ t: "add", old: null, new: n++, text: line.slice(1) });
    else if (line.startsWith("-"))
      out.push({ t: "del", old: o++, new: null, text: line.slice(1) });
    else if (line.startsWith("\\")) out.push({ t: "meta", text: line });
    else out.push({ t: "ctx", old: o++, new: n++, text: line.slice(1) });
  }
  return out;
}

/** Highlighting tokens for one line: `[class, text]` pairs (class "t-<kind>", or "" for plain). */
export type Tokens = Array<[string, string]>;

/**
 * A patch's per-line tokens (`hl`, from compare's or pull files' hl=1, one entry per patch line)
 * looked up by old or new line number; a line's tokens are used only when they spell its text
 * exactly, so a stale or misaligned `hl` falls back to plain text.
 */
export function tokenLookup(
  lines: DiffLine[],
  hl: (Tokens | null)[] | null | undefined,
) {
  const byOld = new Map<number, Tokens>();
  const byNew = new Map<number, Tokens>();
  const at: (Tokens | null)[] = lines.map(() => null);
  if (hl !== null && hl !== undefined)
    lines.forEach((l, i) => {
      const t = hl[i];
      if (
        l.t === "hunk" ||
        l.t === "meta" ||
        t === null ||
        t === undefined ||
        t.map((x) => x[1]).join("") !== l.text
      )
        return;
      at[i] = t;
      if (l.old !== null) byOld.set(l.old, t);
      if (l.new !== null) byNew.set(l.new, t);
    });
  return {
    /** Tokens for line i of `lines`. */
    at: (i: number) => at[i] ?? null,
    /** Tokens for a line of the file by number, if they spell `text`. */
    line: (side: "old" | "new", n: number | null, text: string) => {
      const t =
        n === null ? undefined : (side === "old" ? byOld : byNew).get(n);
      return t !== undefined && t.map((x) => x[1]).join("") === text ? t : null;
    },
  };
}

/** How tabs read in a diff's code cell: the browser's default, which no stylesheet here changes. */
const TAB = 8;

/**
 * A diff line's indentation as the `--ind` its code cell hangs a wrapped line from (content.css): on a
 * phone a long line wraps under its own code, not back at the gutter, so the indentation that shows
 * its structure survives the wrap. In ch, a tab to the next stop of TAB.
 */
export function indentStyle(text: string): { "--ind": string } | undefined {
  let n = 0;
  for (const c of text) {
    if (c === " ") n += 1;
    else if (c === "\t") n += TAB - (n % TAB);
    else break;
  }
  // Unindented: none, as content.css's default (0ch) says, and a long diff's rows carry less.
  return n === 0 ? undefined : { "--ind": `${String(n)}ch` };
}
