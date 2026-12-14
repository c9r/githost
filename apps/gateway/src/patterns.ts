// Ref patterns for writer scoping and protected refs (docs/api/repositories.md, "Ref patterns").

/** A pattern's length as written, at most. */
export const MAX_PATTERN = 256;
/** What normalizePattern may put in front of a pattern. */
const SHORT_PREFIX = "refs/heads/";
/** A pattern's length once normalized, at most: what a token's `refs` stores and its seal carries. */
export const MAX_NORMALIZED_PATTERN = SHORT_PREFIX.length + MAX_PATTERN;

/** `main` → `refs/heads/main`; patterns starting with `refs/` are kept. */
export function normalizePattern(p: string): string {
  return p.startsWith("refs/") ? p : SHORT_PREFIX + p;
}

export function validPattern(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length > 0 &&
    p.length <= MAX_PATTERN &&
    !/[\s\\\0]/.test(p)
  );
}

const cache = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (re === undefined) {
    const src = normalizePattern(pattern)
      .split(/(\*\*|\*)/)
      .map((part) =>
        part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
      )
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

/** More specific first: no wildcards, then more literal characters, then fewer wildcards. */
function specificity(p: string): [number, number, number] {
  const n = normalizePattern(p);
  const wild = (n.match(/\*/g) ?? []).length;
  return [wild > 0 ? 0 : 1, n.replace(/\*/g, "").length, -wild];
}

/**
 * The most specific of `items` whose pattern matches `ref` (branch protection), or null. Ties
 * (equal specificity: no wildcards, literal length, wildcard count) go to the first in `items`,
 * i.e. `protected` order: deterministic, and the only case where order matters.
 */
export function mostSpecific<T extends { pattern: string }>(
  ref: string,
  items: readonly T[],
): T | null {
  let best: T | null = null;
  let bs: [number, number, number] | null = null;
  for (const it of items) {
    if (!compile(it.pattern).test(ref)) continue;
    const s = specificity(it.pattern);
    if (
      bs === null ||
      s[0] > bs[0] ||
      (s[0] === bs[0] && (s[1] > bs[1] || (s[1] === bs[1] && s[2] > bs[2])))
    ) {
      best = it;
      bs = s;
    }
  }
  return best;
}
