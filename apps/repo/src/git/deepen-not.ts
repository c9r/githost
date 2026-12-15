// `deepen-not <ref>` (git's --shallow-exclude) names refs, which only the Repo DO knows: it
// resolves them as git's upload-pack does (refs.c expand_ref) and hands the engine their oids.
// (The gateway's fetch/deepen-not.ts, ported unchanged.)

/** git's ref_rev_parse_rules, in order: what a short name may stand for. */
const RULES: readonly ((n: string) => string)[] = [
  (n: string) => n,
  (n: string) => `refs/${n}`,
  (n: string) => `refs/tags/${n}`,
  (n: string) => `refs/heads/${n}`,
  (n: string) => `refs/remotes/${n}`,
  (n: string) => `refs/remotes/${n}/HEAD`,
];

/** More than this many `deepen-not` lines are refused: each is a few indexed reads. */
const MAX_DEEPEN_NOT = 64;

/**
 * The oid of each name, in order, or git's own refusal (upload-pack.c) for a name that is no
 * ref or more than one. `lookup` reads one ref's value (HEAD included); undefined: no such ref.
 */
function resolveDeepenNot(
  names: string[],
  lookup: (ref: string) => string | undefined,
): { oids: string[] } | { error: string } {
  if (names.length > MAX_DEEPEN_NOT)
    return { error: `githost: at most ${MAX_DEEPEN_NOT} deepen-not refs` };
  const oids: string[] = [];
  for (const name of names) {
    const found = new Set<string>();
    let oid: string | undefined;
    for (const rule of RULES) {
      const ref = rule(name);
      const v = lookup(ref);
      if (v !== undefined && !found.has(ref)) {
        found.add(ref);
        oid ??= v;
      }
    }
    if (found.size === 0 || oid === undefined)
      return {
        error: `git upload-pack: deepen-not is not a ref: deepen-not ${name}`,
      };
    if (found.size > 1)
      return {
        error: `git upload-pack: ambiguous deepen-not: deepen-not ${name}`,
      };
    oids.push(oid);
  }
  return { oids };
}

export { MAX_DEEPEN_NOT, resolveDeepenNot };
