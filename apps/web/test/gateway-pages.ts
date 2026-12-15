// Which of web's pages still reach the gateway's API (lib/api.ts through `locals.api`), by
// reading the source: a file reaches it when it names `locals.api` itself, or imports (not
// type-only) a file that does. Pages are named by their route pattern, as Astro's
// `ctx.routePattern` names them (src/pages/a/[b]/index.astro is /a/[b]).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const SRC = join(import.meta.dirname, "..", "src");
const PAGES = join(SRC, "pages");

/** A use of `locals.api` (not the middleware's assignment), or `api` destructured from Astro.locals. */
const MARKER =
  /\blocals\.api\b(?!\s*=[^=])|\{[^}]*\bapi\b[^}]*\}\s*=\s*Astro\.locals\b/;
/** Value imports and re-exports; `import type` and `export type` are left out. */
const IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

/** A relative import's file, trying the extensions web's sources use. */
function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(dirname(from), spec);
  for (const c of [
    base,
    ...[".ts", ".tsx", ".astro"].map((e) => base + e),
    join(base, "index.ts"),
  ])
    if (existsSync(c) && statSync(c).isFile()) return c;
  return undefined;
}

/** A page file's route pattern. */
export function routePattern(file: string): string {
  const r = relative(PAGES, file)
    .replace(/\.(astro|ts|tsx|md|mdx)$/, "")
    .replace(/(^|\/)index$/, "");
  return "/" + r;
}

/** The route patterns of every page that reaches the gateway's API. */
export function gatewayPages(): Set<string> {
  const reaches = new Map<string, boolean>();
  const visit = (f: string, seen: Set<string>): boolean => {
    const known = reaches.get(f);
    if (known !== undefined) return known;
    if (seen.has(f)) return false;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    let hit = MARKER.test(text);
    if (!hit)
      for (const m of text.matchAll(IMPORT)) {
        const to = resolveImport(f, m[1] ?? "");
        if (to !== undefined && visit(to, seen)) {
          hit = true;
          break;
        }
      }
    reaches.set(f, hit);
    return hit;
  };
  return new Set(
    files(PAGES)
      .filter((f) => /\.(astro|ts|tsx)$/.test(f) && visit(f, new Set()))
      .map(routePattern),
  );
}
