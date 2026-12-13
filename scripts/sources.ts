// githost's own code is TypeScript, never JavaScript (the owner's rule): scripts, tests, gates and
// tools as much as the application. Node runs .ts directly and packages are modules by default, so
// no file needs .js, .mjs or .cjs, and none needs .mts or .cts either. And the TypeScript is held
// to its checks (program strict-ts.md, piece 6): no double cast through unknown, and no comment
// that turns a lint rule or the compiler off. scripts/gate.ts runs `checkSources` first, beside the
// machine-paths check (scripts/paths.ts). There is no list of exceptions: a file that seems to
// need JavaScript, a double cast or a disabled check is a question for the program, not an entry
// here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What a refused file looks like: JavaScript, or TypeScript with a module-kind prefix. */
export const REFUSED = /\.(?:js|mjs|cjs|jsx|mts|cts)$/;

/** Why `path` may not be tracked, or null. Dependencies (node_modules) are not ours. */
export function sourceRefusal(path: string): string | null {
  if (!REFUSED.test(path) || path.split("/").includes("node_modules"))
    return null;
  return /\.(?:mts|cts)$/.test(path)
    ? "a .mts or .cts: plain .ts only"
    : "JavaScript: write it in TypeScript (.ts)";
}

/** Files whose text is code the checks below read: TypeScript, and Astro's frontmatter and scripts. */
const CODE = /\.(?:ts|tsx|astro)$/;

/**
 * What a line may not say, and why. Written so this file doesn't say them: the patterns are split
 * where the refused text is joined.
 */
const REFUSED_TEXT: readonly (readonly [RegExp, string])[] = [
  [
    /\bas\s+unknown\s+as\b/,
    "a double cast through unknown: narrow the value, or change the type",
  ],
  [
    /\b(?:eslint|oxlint)-(?:disable|enable)\b/,
    "a lint directive: fix what the rule names, or take the rule up with the program",
  ],
  [
    /@ts-(?:ignore|expect-error|nocheck)\b/,
    "a compiler directive: fix the type error",
  ],
];

/** Each refused line of `text` (a code file's): `line: why`, 1-based. */
export function textRefusals(text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [re, why] of REFUSED_TEXT)
      if (re.test(line)) out.push(`${i + 1}: ${why}`);
  });
  return out;
}

/** Every tracked file at `root` that must be TypeScript and isn't, or says what TypeScript here may not: `path: why` or `path:line: why`. Empty: clean. */
export function checkSources(root: string): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);
  const out: string[] = [];
  for (const p of tracked) {
    if (p.split("/").includes("node_modules")) continue;
    const why = sourceRefusal(p);
    if (why !== null) out.push(`${p}: ${why}`);
    else if (CODE.test(p))
      for (const r of textRefusals(readFileSync(join(root, p), "utf8")))
        out.push(`${p}:${r}`);
  }
  return out;
}
