// githost's own code is TypeScript, never JavaScript (the owner's rule): scripts, tests, gates and
// tools as much as the application. Node runs .ts directly and packages are modules by default, so
// no file needs .js, .mjs or .cjs, and none needs .mts or .cts either. scripts/gate.ts runs
// `checkSources` first, beside the machine-paths check (scripts/paths.ts).
//
// ALLOWED lists the files still being converted, each with the step that converts it; it shrinks
// to empty as they land. It is never a place for a new file, and never holds a .mts or .cts.
import { execFileSync } from "node:child_process";

/** What a refused file looks like: JavaScript, or TypeScript with a module-kind prefix. */
export const REFUSED = /\.(?:js|mjs|cjs|jsx|mts|cts)$/;

/** Files still being converted: path → the step that converts it. */
export const ALLOWED: ReadonlyMap<string, string> = new Map([
  ["tests/ui/rule.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/run.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/selftest.mjs", "converting in step 3 (tests/ui, design-system)"],
  ["tests/ui/shoot.mjs", "converting in step 3 (tests/ui, design-system)"],
]);

/** Why `path` may not be tracked, or null: refused by its extension and not being converted. */
export function sourceRefusal(
  path: string,
  allowed: ReadonlyMap<string, string> = ALLOWED,
): string | null {
  if (!REFUSED.test(path) || path.split("/").includes("node_modules"))
    return null;
  if (/\.(?:mts|cts)$/.test(path)) return "a .mts or .cts: plain .ts only";
  return allowed.has(path) ? null : "JavaScript: write it in TypeScript (.ts)";
}

/**
 * Every tracked file at `root` that must be TypeScript and isn't, and every ALLOWED entry that is
 * no longer tracked (converted: take it off the list): `path: why`. Empty: clean.
 */
export function checkSources(
  root: string,
  allowed: ReadonlyMap<string, string> = ALLOWED,
): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);
  const out: string[] = [];
  for (const p of tracked) {
    const why = sourceRefusal(p, allowed);
    if (why) out.push(`${p}: ${why}`);
  }
  const have = new Set(tracked);
  for (const p of allowed.keys())
    if (!have.has(p))
      out.push(`${p}: converted, so off scripts/sources.ts's ALLOWED`);
  return out;
}
