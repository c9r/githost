export type DiffLine =
  | { t: "hunk"; text: string }
  | { t: "ctx" | "add" | "del"; old: number | null; new: number | null; text: string }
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
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      out.push({ t: "hunk", text: line });
    } else if (line.startsWith("+")) out.push({ t: "add", old: null, new: n++, text: line.slice(1) });
    else if (line.startsWith("-")) out.push({ t: "del", old: o++, new: null, text: line.slice(1) });
    else if (line.startsWith("\\")) out.push({ t: "meta", text: line });
    else out.push({ t: "ctx", old: o++, new: n++, text: line.slice(1) });
  }
  return out;
}
