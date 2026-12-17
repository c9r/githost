/**
 * A compare URL's `<base>...<head>` as GitHub reads it: three dots (or two, which GitHub takes the
 * same way on its compare page) between the refs, or a head alone (base null: the default branch).
 * A ref name never holds `..` (git check-ref-format), so the first `...` or `..` divides them.
 * Null for an empty spec or a side left empty, and for the `.diff` and `.patch` downloads, which
 * aren't served.
 */
export function compareSpec(
  spec: string,
): { readonly base: string | null; readonly head: string } | null {
  if (spec === "" || spec.endsWith(".diff") || spec.endsWith(".patch"))
    return null;
  const three = spec.indexOf("...");
  const two = spec.indexOf("..");
  const at = three >= 0 ? three : two;
  if (at < 0) return { base: null, head: spec };
  const base = spec.slice(0, at);
  const head = spec.slice(at + (three >= 0 ? 3 : 2));
  return base === "" || head === "" ? null : { base, head };
}
