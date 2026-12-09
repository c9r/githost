// Ref patterns for writer scoping and protected refs (docs/API.md, "Ref patterns").

/** `main` → `refs/heads/main`; patterns starting with `refs/` are kept. */
export function normalizePattern(p: string): string {
  return p.startsWith("refs/") ? p : `refs/heads/${p}`;
}

export function validPattern(p: unknown): p is string {
  return typeof p === "string" && p.length > 0 && p.length <= 256 && !/[\s\\\0]/.test(p);
}

const cache = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    const src = normalizePattern(pattern)
      .split(/(\*\*|\*)/)
      .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    re = new RegExp(`^${src}$`);
    if (cache.size > 1000) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

export function matchesAny(ref: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => compile(p).test(ref));
}
