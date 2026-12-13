#!/usr/bin/env node
// The Safari baseline probe. WebKit puts the baseline of an inline-block (or -flex, -grid) whose
// overflow isn't visible at its bottom edge (CSS 2.1's rule; Chrome exempts `clip`), so its text
// rides above the line in Safari while Chrome, and the gate's Chromium, measure it on the line.
// Chrome can't see it, so it's read here, statically, from the source: every rule in the web app's
// CSS (.css files and .astro <style> blocks) that sets an inline display and a non-visible overflow.
// A box that carries a baseline never clips: put the ellipsis on an inner item (`.ref` > `.ref-t`)
// and hide a separator with clip-path. A rule whose baseline never shows says so with a comment
// containing `baseline:` in the rule or just before it.
//
//   node tests/ui/inline-baseline.ts   list every such rule; exit 1 if there is one
//
// It reads one rule at a time: a display and an overflow set by two different rules on one element
// aren't seen.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// The tree whose CSS is read: $UI_ROOT when the gate serves another tree (ui-same runs this harness
// from a copy beside an older githost), else the one this file is in.
const ROOT =
  process.env.UI_ROOT !== undefined && process.env.UI_ROOT !== ""
    ? resolve(process.env.UI_ROOT)
    : new URL("../../", import.meta.url).pathname;
const SRC = join(ROOT, "apps/web/src");

function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(css|astro)$/.test(n)) yield p;
  }
}

/** The CSS of a file and where it starts: an .astro file contributes its <style> blocks. */
function css(path: string, text: string): { code: string; offset: number }[] {
  if (path.endsWith(".css")) return [{ code: text, offset: 0 }];
  return [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => ({
    code: m[1] ?? "",
    offset: m.index + m[0].indexOf(">") + 1,
  }));
}

const INLINE = /(^|;)\s*display\s*:\s*inline-(block|flex|grid)\b/;
const CLIPS =
  /(^|;)\s*overflow(-[xy]|-block|-inline)?\s*:\s*(clip|hidden|auto|scroll)\b/;

export interface Flag {
  file: string;
  line: number;
  selector: string;
}

export function scan(): Flag[] {
  const flags: Flag[] = [];
  for (const path of files(SRC)) {
    const text = readFileSync(path, "utf8");
    for (const { code, offset } of css(path, text)) {
      // Peel innermost blocks, so rules inside @media and @layer are seen too. A replacement keeps
      // the length, so offsets stay true.
      let src = code;
      for (let pass = 0; pass < 6; pass++) {
        // A matched block always comes back as spaces, so nothing changed means nothing matched.
        const next = src.replace(
          /([^{};]*)\{([^{}]*)\}/g,
          (all: string, prelude: string, body: string, at: number) => {
            const flat = body.replace(/\/\*[\s\S]*?\*\//g, "");
            if (
              INLINE.test(flat) &&
              CLIPS.test(flat) &&
              !/baseline:/.test(body) &&
              !/baseline:/.test(prelude)
            ) {
              // The selector is what follows the last comment (a comment with a `;` in it splits the prelude).
              const sel = prelude
                .slice(prelude.lastIndexOf("*/") + 1)
                .replace(/^\//, "");
              const start =
                offset + at + prelude.length - sel.trimStart().length;
              flags.push({
                file: relative(ROOT, path),
                line: text.slice(0, start).split("\n").length,
                selector: sel
                  .replace(/\/\*[\s\S]*?\*\//g, "")
                  .trim()
                  .replace(/\s+/g, " ")
                  .slice(-80),
              });
            }
            return " ".repeat(all.length);
          },
        );
        if (next === src) break;
        src = next;
      }
    }
  }
  return flags;
}

if (import.meta.main) {
  const flags = scan();
  for (const f of flags)
    console.log(
      `${f.file}:${f.line}  ${f.selector}  inline box with overflow: its baseline is its bottom edge in Safari`,
    );
  console.log(
    flags.length > 0
      ? `inline-baseline: ${flags.length} rules put an inline box's baseline at its bottom edge in Safari (docs/contributing/ui.md "Baselines")`
      : "inline-baseline: no inline box clips its own text (Safari keeps every chip on its line)",
  );
  process.exit(flags.length > 0 ? 1 : 0);
}
