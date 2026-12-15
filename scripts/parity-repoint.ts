// `node scripts/parity-repoint.ts`: re-point the parity record's citations that code has moved under.
//
// A row's `system` is path:line and its `anchor` is text the gate (apps/web/test/gaps.test.ts)
// requires within three lines of it. When a change moves code, every row citing that code fails the
// gate though its check is still there, a few lines off. This finds each such row's anchor in its
// file, nearest the old line, and rewrites the line number in the row's own file (tests/parity/*.ts),
// so a merge that moves code is followed by one command rather than by hand.
//
// It only ever moves a line to where the row's own anchor is. A row whose anchor is gone from its
// file is listed and left alone: its check changed or went, and someone has to read it again. Run
// gaps.test afterwards; then oxfmt.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Parity from "../tests/parity/parity.ts";

const ROOT = join(import.meta.dirname, "..");
const LOCATION = /^(.+):(\d+)$/;
const WINDOW = 3;

/** The 1-based line nearest `line` whose text holds `anchor`, or undefined. */
function nearest(
  lines: readonly string[],
  line: number,
  anchor: string,
): number | undefined {
  let best: number | undefined;
  for (let i = 0; i < lines.length; i++)
    if (
      lines[i]!.includes(anchor) &&
      (best === undefined || Math.abs(i + 1 - line) < Math.abs(best - line))
    )
      best = i + 1;
  return best;
}

/** Where row `id` starts in an area file's text: `id: "X"`, or engine's `e(\n    N,`. */
function rowStart(text: string, id: string): number {
  const literal = text.indexOf(`id: "${id}",`);
  if (literal >= 0) return literal;
  const n = /^[A-Z]-(\d+)$/.exec(id)?.[1];
  const helper =
    n === undefined ? null : new RegExp(`\\(\\n\\s+${n},\\n`).exec(text);
  return helper?.index ?? -1;
}

const files = new Map<string, string>();
const gone: string[] = [];
let moved = 0;
for (const area of Parity.AREAS) {
  const file = join(ROOT, "tests", "parity", area.id + ".ts");
  for (const r of area.rows) {
    if (r.system === null || r.anchor === undefined) continue;
    const m = LOCATION.exec(r.system);
    if (m === null) continue;
    const [, path, at] = m as unknown as [string, string, string];
    let lines: string[];
    try {
      lines = readFileSync(join(ROOT, path), "utf8").split("\n");
    } catch {
      gone.push(`${r.id}: no file ${path}`);
      continue;
    }
    const line = Number(at);
    const anchor = r.anchor.trim();
    if (
      lines
        .slice(Math.max(0, line - 1 - WINDOW), line + WINDOW)
        .some((l) => l.includes(anchor))
    )
      continue;
    const to = nearest(lines, line, anchor);
    if (to === undefined) {
      gone.push(`${r.id}: ${r.system} no longer holds "${anchor}"`);
      continue;
    }
    const text = files.get(file) ?? readFileSync(file, "utf8");
    const start = rowStart(text, r.id);
    const from = `"${path}:${at}"`;
    const where = start < 0 ? -1 : text.indexOf(from, start);
    if (where < 0) {
      gone.push(`${r.id}: can't find its system in ${area.id}.ts`);
      continue;
    }
    files.set(
      file,
      text.slice(0, where) +
        `"${path}:${to}"` +
        text.slice(where + from.length),
    );
    moved++;
  }
}
for (const [file, text] of files) writeFileSync(file, text);
console.log(`re-pointed ${String(moved)} row(s)`);
if (gone.length > 0) {
  console.log("left for someone to read again:");
  for (const g of gone) console.log("  " + g);
  process.exitCode = 1;
}
