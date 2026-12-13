// The icons' URLs, versioned by a hash of each file's bytes (astro.config.ts, icons()). A browser
// keeps a favicon until its URL changes, so a new mark reaches it only through a new URL.
import versions from "virtual:icons";

/** `/favicon.svg` → `/favicon.svg?v=<hash>`; unchanged for a path that isn't a versioned icon. */
export function icon(path: string): string {
  const v = versions[path.replace(/^\//, "")];
  return v === undefined ? path : `${path}?v=${v}`;
}
