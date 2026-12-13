// githost's own code is TypeScript, never JavaScript (the owner's rule): scripts, tests, gates and
// tools as much as the application. Node runs .ts directly and packages are modules by default, so
// no file needs .js, .mjs or .cjs, and none needs .mts or .cts either. scripts/gate.ts runs
// `checkSources` first, beside the machine-paths check (scripts/paths.ts). There is no list of
// exceptions: the conversion is done, and a file that seems to need JavaScript is a question for
// the program, not an entry here.
import { execFileSync } from "node:child_process";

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

/** Every tracked file at `root` that must be TypeScript and isn't: `path: why`. Empty: clean. */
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
    const why = sourceRefusal(p);
    if (why !== null) out.push(`${p}: ${why}`);
  }
  return out;
}
