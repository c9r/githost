#!/usr/bin/env node
// The spacing probe: every padding, margin and gap in the web app's CSS is one of the named levels
// in styles/tokens.css ("Spacing", the owner's decision via design-director, 2026-12-12), or 0, or
// auto, or carries its reason. A raw length or a step of the raw scale (--space-1…8) is flagged.
// Radii too ("Curvature", the same day): --radius-control, --radius-container, --radius-full (a
// person, a state pill, a disc) or 0; the older names (--radius-sm/md/lg/card) are flagged until
// each use is mapped. The same `spacing:` reason exempts a radius (an identity mark's drawn shape).
//
//   node tests/ui/spacing.ts            report: every flagged declaration, by file
//   node tests/ui/spacing.ts --strict   the same, and exit 1 if anything is flagged
//   node tests/ui/spacing.ts --summary  counts by file and by value only
//
// A declaration keeps a raw value only with its reason written beside it: a comment containing
// `spacing:` on the declaration's own line, or directly before its rule (that exempts the rule).
// Static by design: it reads the source, so it sees every rule, including ones no page renders yet.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;
const SRC = join(ROOT, "apps/web/src");
const LEVELS = [
  "--space-inline",
  "--pad-inline",
  "--pad-row",
  "--pad-sheet",
  "--gap-rows",
  "--gap-section",
];
const RADII = ["--radius-control", "--radius-container", "--radius-full"];
const PROP =
  /^(?:(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?|border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius)$/;
const args = new Set(process.argv.slice(2));

function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(css|astro)$/.test(n) && !p.endsWith("styles/tokens.css"))
      yield p;
  }
}

// The CSS of a file, with each character's line: an .astro file contributes its <style> blocks.
interface Chunk {
  code: string;
  offset: number;
  text: string;
}
export interface Flag {
  file: string;
  line: number;
  sel: string;
  prop: string;
  value: string;
}

function css(path: string): Chunk[] {
  const text = readFileSync(path, "utf8");
  if (path.endsWith(".css")) return [{ code: text, offset: 0, text }];
  const out: Chunk[] = [];
  for (const m of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g))
    out.push({
      code: m[1] ?? "",
      offset: m.index + m[0].indexOf(">") + 1,
      text,
    });
  return out;
}

const lineOf = (text: string, i: number): number =>
  text.slice(0, i).split("\n").length;

/** Is the value built only from the levels, 0, auto and arithmetic? */
export function ok(value: string, prop = "padding"): boolean {
  const allowed = /radius/.test(prop) ? RADII : LEVELS;
  let v = value.replace(/!important/g, "");
  v = v.replace(
    /var\(\s*(--[\w-]+)\s*(?:,[^()]*(?:\([^()]*\))?[^()]*)?\)/g,
    (_all: string, name: string) => (allowed.includes(name) ? " L " : " X "),
  );
  if (/\bX\b/.test(v)) return false;
  // A nested corner is its container's less the inset between them (concentric): `L - 1px`.
  if (allowed === RADII) v = v.replace(/\bL\s*-\s*\d*\.?\d+(?:px|rem)\b/g, "L");
  // What's left: L, 0, auto, calc/min/max/clamp, unitless multipliers, operators, parentheses.
  return v
    .replace(/\b(?:calc|min|max|clamp)\(/g, "(")
    .split(/[\s(),*/+-]+/)
    .filter(Boolean)
    .every((t: string) => t === "L" || t === "auto" || /^\d*\.?\d+$/.test(t));
}

export function scan(): Flag[] {
  const flags: Flag[] = [];
  for (const path of files(SRC)) {
    for (const { code, offset, text } of css(path)) {
      // Walk innermost blocks: a block's selector (or prelude) is what's between the last `;`, `{`
      // or `}` and its `{`. Comments are kept for reasons, dropped from declarations.
      const re = /([^{};]*)\{([^{}]*)\}/g;
      let src = code;
      // Repeatedly peel innermost blocks so nested @media rules are seen too.
      for (let pass = 0; pass < 6; pass++) {
        // A matched block always comes back as spaces, so nothing changed means nothing matched.
        const next = src.replace(
          re,
          (all: string, prelude: string, body: string, at: number) => {
            const ruleExempt = /spacing:/.test(prelude);
            let pos = at + prelude.length + 1;
            for (const decl of body.split(";")) {
              const blank = decl.replace(
                /\/\*(?![\s\S]*spacing:)[\s\S]*?\*\//g,
                (c: string) => " ".repeat(c.length),
              );
              const m =
                /^\s*(?:\/\*[\s\S]*?\*\/\s*)*([\w-]+)\s*:\s*([\s\S]*?)\s*$/.exec(
                  blank,
                );
              const prop = m?.[1],
                raw = m?.[2];
              if (prop !== undefined && raw !== undefined && PROP.test(prop)) {
                const value = raw.replace(/\/\*[\s\S]*?\*\//g, "").trim();
                const abs = offset + pos + blank.indexOf(prop);
                const line = lineOf(text, abs);
                const lineText = text.split("\n")[line - 1] ?? "";
                const exempt =
                  ruleExempt ||
                  /spacing:/.test(lineText) ||
                  /spacing:/.test(decl);
                if (!exempt && !ok(value, prop)) {
                  const sel = prelude
                    .replace(/\/\*[\s\S]*?\*\//g, "")
                    .trim()
                    .replace(/\s+/g, " ")
                    .slice(-80);
                  flags.push({
                    file: relative(ROOT, path),
                    line,
                    sel,
                    prop,
                    value,
                  });
                }
              }
              pos += decl.length + 1;
            }
            // Keep offsets stable: blank the block out with spaces of the same length.
            return all.replace(/[^\n]/g, " ");
          },
        );
        if (next === src) break;
        src = next;
      }
    }
  }
  return flags;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const flags = scan();
  const byFile = new Map<string, Flag[]>();
  for (const f of flags) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  if (args.has("--summary")) {
    for (const [file, fs] of [...byFile].sort(
      (a, b) => b[1].length - a[1].length,
    ))
      console.log(String(fs.length).padStart(4), file);
    const byValue = new Map<string, number>();
    for (const f of flags)
      byValue.set(f.value, (byValue.get(f.value) ?? 0) + 1);
    console.log("\nby value:");
    for (const [v, n] of [...byValue].sort((a, b) => b[1] - a[1]).slice(0, 40))
      console.log(String(n).padStart(4), v);
  } else {
    for (const [file, fs] of byFile) {
      console.log(file);
      for (const f of fs)
        console.log(
          `  ${String(f.line).padStart(4)}  ${f.prop}: ${f.value}    ${f.sel}`,
        );
    }
  }
  console.log(
    `\nspacing: ${flags.length} declaration${flags.length === 1 ? "" : "s"} off the levels, in ${byFile.size} files${args.has("--strict") ? "" : " (report only)"}`,
  );
  if (args.has("--strict") && flags.length > 0) process.exit(1);
}
