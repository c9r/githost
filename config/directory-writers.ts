// The directory's single writers (program design/directory.md): each D1 table has one Worker that
// writes it, and every other Worker only reads. @githost/directory's modules carry that split:
// `accounts` is auth's, `repos` and `facts` are repo's, and `read` is everyone's. The core under
// the writers (`d1`, whose `write` it holds, and `schema`) is the writers' too: `read` re-exports
// what a reader needs of it. check.ts holds every import in the tree to this table.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { WORKERS, type Role } from "./workers.ts";

/** Who may import each of @githost/directory's modules; a module not listed is anyone's. */
export const DIRECTORY_IMPORTERS: Readonly<Record<string, readonly Role[]>> = {
  accounts: ["auth"],
  repos: ["repo"],
  projects: ["repo"],
  facts: ["repo"],
  d1: ["auth", "repo"],
  schema: ["auth", "repo"],
};

/** The package's own folder: its modules import each other freely. */
const PACKAGE = "packages/directory";

/** A source file, by its path from the root. */
export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

const SPECIFIERS =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/**
 * Type-only imports and re-exports: a type can't write, so a reader may name the core's types (a
 * test's fake D1, say). Removed before the scan.
 */
const TYPE_ONLY = /\b(?:import|export)\s+type\s+[^;]*?\bfrom\s*["'][^"']+["']/g;

/** Which of @githost/directory's modules `specifier`, imported from `path`, names, if any. */
function directoryModule(path: string, specifier: string): string | undefined {
  const bare = /^@githost\/directory\/([^/]+)$/.exec(specifier);
  if (bare !== null) return bare[1];
  if (!specifier.startsWith(".")) return undefined;
  const target = relative(".", join(dirname(path), specifier));
  const inside = /^packages\/directory\/src\/([^/]+?)(?:\.ts)?$/.exec(target);
  return inside?.[1];
}

/** The Worker `path` belongs to, if it's under one's folder. */
function roleOf(path: string): Role | undefined {
  return WORKERS.find((w) => path.startsWith(w.dir + "/"))?.role;
}

/** Every import of a directory module by a file whose Worker may not, as words. */
export function directoryImportProblems(
  files: readonly SourceFile[],
): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f.path.startsWith(PACKAGE + "/")) continue;
    const role = roleOf(f.path);
    for (const m of f.text.replace(TYPE_ONLY, "").matchAll(SPECIFIERS)) {
      const mod = directoryModule(f.path, m[1] ?? "");
      if (mod === undefined) continue;
      const may = DIRECTORY_IMPORTERS[mod];
      if (may !== undefined && (role === undefined || !may.includes(role)))
        out.push(
          `${f.path} imports @githost/directory/${mod}, which only ${may.join(" and ")} may`,
        );
    }
  }
  return out;
}

const SKIP = new Set([
  "node_modules",
  ".cloudflare",
  "dist",
  ".astro",
  "target",
]);
const SOURCE = /\.(?:ts|tsx|astro)$/;

/** Every source file under `root`'s apps, packages, scripts, config and tests. */
export function sourceFiles(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(resolve(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const path = dir + "/" + e.name;
      if (e.isDirectory()) walk(path);
      else if (SOURCE.test(e.name))
        out.push({ path, text: readFileSync(resolve(root, path), "utf8") });
    }
  };
  for (const top of ["apps", "packages", "scripts", "config", "tests"])
    walk(top);
  return out;
}
