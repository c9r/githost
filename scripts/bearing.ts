// The tests that bear on a change, and the files that import it, read from the imports themselves.
//
// For each changed file: the test files nearest to it by imports (those that import it, or where none does, those
// that import what does), and the tests named for its part of the code (apps/repo/src/merge/… has
// apps/repo/test/merge.test.ts and merge-path.test.ts), which often reach it over HTTP and import nothing of it.
//
// Nearest, not all: every Worker's tests reach every file of it through its entry, so following imports to the end
// reaches a median of 94 of apps/repo's 133 test files. Nearest reaches a median of 1. Where even the nearest are
// more than SHARED, the file is a helper everyone uses, and being near it says little: only the tests named for it
// run, and the types hold the rest.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** More nearest tests than this, and the file is shared. */
export const SHARED = 12;

/** Test files that run alone, serving nothing. */
const TEST =
  /^(?:(?:apps|packages)\/[^/]+\/test\/.*|tests\/(?:build|paths|backup)\/[^/]+|brand\/test\/[^/]+|plugins\/githost\/test\/[^/]+)\.test\.tsx?$/;
const LEFT_OUT = new Set(["node_modules", "dist", "target"]);
const TOPS = [
  "apps",
  "packages",
  "config",
  "scripts",
  "tests",
  "brand",
  "plugins",
];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    LEFT_OUT.has(e.name) || (e.name.startsWith(".") && e.isDirectory())
      ? []
      : e.isDirectory()
        ? walk(join(dir, e.name))
        : [join(dir, e.name)],
  );
}

/** A package's `exports` as far as this reads them: a path, or the first path under its conditions. */
function target(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v !== "object" || v === null) return undefined;
  for (const inner of Object.values(v)) {
    const found = target(inner);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Who imports each file, by path from the root. A deleted file is here too, under the path its importers name. */
interface Importers {
  /** Every import: whose types a change can break. */
  all: Map<string, Set<string>>;
  /** Without the type-only ones, which run nothing: whose behavior it can. */
  run: Map<string, Set<string>>;
}

const IMPORT =
  /\b(?:from|import)\s*\(?\s*["']([^"']+)["']|new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url/g;
const TYPE_ONLY =
  /\b(?:import|export)\s+type\b[^"';]*?\sfrom\s+["'][^"']+["']/g;

function readImporters(root: string): Importers {
  const files = TOPS.flatMap((t) => walk(join(root, t)));
  const there = new Set(files);
  const packages = new Map<string, { dir: string; exports: unknown }>();
  for (const top of ["apps", "packages"])
    for (const leaf of readdirSync(join(root, top))) {
      const at = join(root, top, leaf, "package.json");
      if (!existsSync(at)) continue;
      const json = JSON.parse(readFileSync(at, "utf8")) as {
        name: string;
        exports?: unknown;
      };
      packages.set(json.name, { dir: dirname(at), exports: json.exports });
    }
  const inPackage = (specifier: string): string | undefined => {
    const m = /^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/.exec(specifier);
    const p = packages.get(m?.[1] ?? "");
    if (p === undefined) return undefined;
    const sub = `.${m?.[2] ?? ""}`;
    if (typeof p.exports !== "object" || p.exports === null) {
      const only = target(p.exports);
      return only === undefined ? undefined : resolve(p.dir, only);
    }
    for (const [key, v] of Object.entries(p.exports)) {
      const to = target(v);
      if (to === undefined) continue;
      if (key === sub) return resolve(p.dir, to);
      const [head, tail] = key.split("*");
      if (
        tail !== undefined &&
        head !== undefined &&
        sub.startsWith(head) &&
        sub.endsWith(tail)
      )
        return resolve(
          p.dir,
          to.replace("*", sub.slice(head.length, sub.length - tail.length)),
        );
    }
    return undefined;
  };
  const reading = (from: string, text: string): Set<string> => {
    const to = new Set<string>();
    for (const [, named, beside] of text.matchAll(IMPORT)) {
      const specifier = named ?? beside ?? "";
      let at: string | undefined;
      if (specifier.startsWith(".")) {
        const p = resolve(dirname(from), specifier.replace(/\?.*$/, ""));
        at =
          [p, `${p}.ts`, `${p}.tsx`, join(p, "index.ts")].find((c) =>
            there.has(c),
          ) ?? (/\.[a-z]+$/.test(p) ? p : `${p}.ts`);
      } else at = inPackage(specifier);
      if (at !== undefined) to.add(relative(root, at));
    }
    return to;
  };
  const out: Importers = { all: new Map(), run: new Map() };
  for (const from of files) {
    if (!/\.(?:tsx?|astro)$/.test(from)) continue;
    const text = readFileSync(from, "utf8");
    for (const [by, read] of [
      [out.all, text],
      [out.run, text.replace(TYPE_ONLY, "")],
    ] as const)
      for (const to of reading(from, read))
        by.set(to, (by.get(to) ?? new Set()).add(relative(root, from)));
  }
  return out;
}

const read = new Map<string, Importers>();
function importers(root: string): Importers {
  const known = read.get(root) ?? readImporters(root);
  read.set(root, known);
  return known;
}

/** The files that import any of `files` directly. */
export function importersOf(root: string, files: readonly string[]): string[] {
  const by = importers(root).all;
  return [...new Set(files.flatMap((f) => [...(by.get(f) ?? [])]))];
}

/** The test files nearest to `file` by imports: itself, or the first found going out from it. */
function nearest(by: Map<string, Set<string>>, file: string): string[] {
  if (TEST.test(file)) return [file];
  const seen = new Set([file]);
  for (let level = [file]; level.length > 0;) {
    const next: string[] = [];
    for (const f of level)
      for (const i of by.get(f) ?? [])
        if (!seen.has(i)) {
          seen.add(i);
          next.push(i);
        }
    const found = next.filter((f) => TEST.test(f));
    if (found.length > 0) return found;
    level = next;
  }
  return [];
}

/** The test files named for a source file's part of its package: src/merge/… has test/merge.test.ts, merge-path.test.ts. */
export function named(file: string, tests: readonly string[]): string[] {
  const m = /^((?:apps|packages)\/[^/]+)\/src\/([^/.]+)/.exec(file);
  if (m === null) return [];
  const [, home = "", part = ""] = m;
  return tests.filter((t) => {
    if (!t.startsWith(`${home}/test/`)) return false;
    const name = t.slice(t.lastIndexOf("/") + 1);
    return name.startsWith(`${part}.`) || name.startsWith(`${part}-`);
  });
}

/** The tests a change to `files` should run, and the shared files whose own tests were too many to say anything. */
export function bearing(
  root: string,
  files: readonly string[],
): { run: string[]; shared: { file: string; reached: number }[] } {
  const by = importers(root).run;
  const tests = TOPS.flatMap((t) => walk(join(root, t)))
    .map((f) => relative(root, f))
    .filter((f) => TEST.test(f));
  const run = new Set<string>();
  const shared: { file: string; reached: number }[] = [];
  for (const file of files) {
    const near = nearest(by, file);
    if (near.length > SHARED) shared.push({ file, reached: near.length });
    else for (const t of near) run.add(t);
    if (/\.(?:tsx?|sql)$/.test(file))
      for (const t of named(file, tests)) run.add(t);
  }
  return { run: [...run].sort(), shared };
}

/** Where the web's pages are: tests/web/pages.json names them from here. */
const PAGES = "apps/web/src/pages/";
/** More pages than this, and a change is to what every page shares: the whole web suite runs. */
export const MANY_PAGES = 40;

/**
 * The web pages a change reaches by imports, as tests/web/pages.json names them, for the web checks that
 * request them; `whole` when it should run them all: a change to the web's own code that reaches no page
 * (its middleware, its entry) or more than MANY_PAGES of them (a layout), or to auth's, which decides what every
 * signed-in page may do and which no page imports: the web Worker reaches it over a service binding
 * (access-set's refusal in goal-ops broke three pages, and no import led there).
 */
export function pagesReached(
  root: string,
  files: readonly string[],
): { pages: string[]; whole: boolean } {
  const by = importers(root).all;
  const pages = new Set<string>();
  let whole = false;
  for (const file of files) {
    const reached = new Set<string>();
    const seen = new Set([file]);
    for (let level = [file]; level.length > 0;) {
      const next: string[] = [];
      for (const f of level) {
        if (f.startsWith(PAGES)) reached.add(f.slice(PAGES.length));
        for (const i of by.get(f) ?? [])
          if (!seen.has(i)) {
            seen.add(i);
            next.push(i);
          }
      }
      level = next;
    }
    const ownCode =
      file.startsWith("apps/web/src/") && /\.(?:tsx?|astro|css)$/.test(file);
    const authCode = file.startsWith("apps/auth/src/") && file.endsWith(".ts");
    if (
      authCode ||
      reached.size > MANY_PAGES ||
      (ownCode && reached.size === 0)
    )
      whole = true;
    for (const p of reached) pages.add(p);
  }
  return { pages: [...pages].sort(), whole };
}
