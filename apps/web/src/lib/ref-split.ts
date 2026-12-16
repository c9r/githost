// Where the ref ends in GitHub's `/blob/<ref>/<path>` and `/tree/<ref>/<path>` (lib/path-ref.ts).

/** A commit, whole: it holds no slash, so there's nothing to look up. */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface Split {
  /** As the pages' `?ref=` takes it; "" for the default branch. */
  readonly ref: string;
  readonly path: string;
}

/** What `rest` says without asking: a whole commit, or HEAD, leads it. Null: the refs decide. */
export function plainSplit(rest: string): Split | null {
  const i = rest.indexOf("/");
  const first = i < 0 ? rest : rest.slice(0, i);
  const path = i < 0 ? "" : rest.slice(i + 1);
  if (first === "HEAD") return { ref: "", path };
  return OID.test(first) ? { ref: first, path } : null;
}

/**
 * `rest` divided where a ref in `names` (full names, the ones it starts with) ends: a branch before
 * a tag, since git keeps no branch under another branch's name, but a tag may share one. With
 * neither, the first segment is the ref: an abbreviated commit, or nothing, which the page says.
 */
export function splitAt(rest: string, names: readonly string[]): Split {
  for (const kind of ["refs/heads/", "refs/tags/"]) {
    const ref = names.find((n) => n.startsWith(kind));
    if (ref === undefined) continue;
    const said = rest.startsWith(kind) ? ref : ref.slice(kind.length);
    return { ref, path: rest.slice(said.length + 1) };
  }
  const i = rest.indexOf("/");
  return i < 0
    ? { ref: rest, path: "" }
    : { ref: rest.slice(0, i), path: rest.slice(i + 1) };
}
