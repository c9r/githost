// Machine paths stay out of githost (the owner's rule): nothing about the filesystem of whoever
// built it goes into git, in code, docs, tests, test output or commit messages. This module is the
// one matcher; scripts/gate.ts runs it first (`checkPaths`), and the built-in hook planned in the
// program's hooks.md reuses `pathHits`.
//
// A hit is an absolute home path (a Unix home under /Users or /home, a Windows profile under
// C:\Users) naming a real account, or one of this program's own machine markers. A placeholder
// stands for a path and is never a hit: a segment written <name>, $USER, ${HOME} or {user}. A line
// that must show a real shape carries the marker `paths-ok` and is skipped whole. Prefer
// placeholders (<checkout>, $ROOT) or paths derived at run time.
import { execFileSync } from "node:child_process";

/** A path segment that is a placeholder, not an account name. */
const PLACEHOLDER = String.raw`(?:<[^>\s]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\{[^}\s]*\})`;

/** What a hit looks like: [what it is, pattern]. */
export const RULES: [what: string, re: RegExp][] = [
  // A segment that starts with <, $ or { is a placeholder: the name class can't begin with one.
  ["home path", /\/(?:Users|home)\/[A-Za-z0-9._-]+\//],
  [
    "Windows profile path",
    new RegExp(String.raw`[A-Za-z]:\\Users\\(?!${PLACEHOLDER})`, "i"),
  ],
  ["program folder", /(?:~\/)?\.agent-programs\b/], // paths-ok
  ["home checkout", /~\/Code\//], // paths-ok
  ["dogfood folder", /\.githost-dogfood/], // paths-ok
  ["run folder", /capstone-20\d\d/], // paths-ok
];

/** The marker that lets one line through. */
export const MARKER = "paths-ok";

/** The rules `line` breaks (empty: none, or it carries the marker). */
export function pathHits(line: string): string[] {
  if (line.includes(MARKER)) return [];
  return RULES.filter(([, re]) => re.test(line)).map(([what]) => what);
}

/** One extended regex for git grep that finds every candidate line (pathHits then decides). */
const CANDIDATES = String.raw`/(Users|home)/|[A-Za-z]:\\Users\\|\.agent-programs|~/Code/|\.githost-dogfood|capstone-20`; // paths-ok

/**
 * Every hit in the tracked tree at `root` and in the messages of the commits being landed
 * (`base`..HEAD): `file:line: …` or `commit <sha>: …`. Empty: clean.
 */
export function checkPaths(root: string, base = "origin/main"): string[] {
  const git = (...a: string[]): string =>
    execFileSync("git", a, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const out: string[] = [];
  let grep = "";
  try {
    grep = git("grep", "-n", "-I", "-E", "-e", CANDIDATES);
  } catch (e) {
    // git grep exits 1 when nothing matches.
    if ((e as { status?: number }).status !== 1) throw e;
  }
  for (const l of grep.split("\n").filter(Boolean)) {
    const [, file, line, text] = /^([^:]+):(\d+):(.*)$/.exec(l) ?? [];
    if (file === undefined || line === undefined || text === undefined)
      continue;
    const hits = pathHits(text);
    if (hits.length > 0)
      out.push(
        `${file}:${line}: ${hits.join(", ")}: ${text.trim().slice(0, 160)}`,
      );
  }
  let log = "";
  try {
    log = git("log", "--format=%x00%H%n%B", `${base}..HEAD`);
  } catch {
    // No base here (a fresh clone without origin/main): the tree is still checked.
  }
  for (const c of log.split("\0").filter(Boolean)) {
    const [sha = "", ...body] = c.split("\n");
    for (const line of body) {
      const hits = pathHits(line);
      if (hits.length > 0)
        out.push(
          `commit ${sha.slice(0, 8)}: ${hits.join(", ")}: ${line.trim().slice(0, 160)}`,
        );
    }
  }
  return out;
}

// Run alone (`node scripts/paths.ts [base]`, land.ts's paths check): the hits, and exit 1 when there are any.
if (import.meta.main) {
  const hits = checkPaths(process.cwd(), process.argv[2] ?? "origin/main");
  if (hits.length > 0) {
    console.error(
      `machine paths (use a placeholder such as <checkout> or $ROOT, or mark a line that must show one with paths-ok):\n  ${hits.slice(0, 50).join("\n  ")}`,
    );
    process.exit(1);
  }
}
