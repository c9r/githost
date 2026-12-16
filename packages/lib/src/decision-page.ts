// A decision's page is under its repository's `/decisions/`, so a decision in the root's decisions folder
// is addressed without that folder's name again: `decisions/ship.md` is …/decisions/ship.md, not
// …/decisions/decisions/ship.md. Every other path is addressed whole, a project's decisions included.

const ROOT = "decisions/";

/** The part of a decision's page address after `/decisions/`, unencoded. */
export function decisionSlug(path: string): string {
  const rest = path.startsWith(ROOT) ? path.slice(ROOT.length) : path;
  // A slug that starts with the folder's name again, or names no file, keeps the whole path, so
  // every address reads back as one file first.
  return rest === "" || rest.startsWith(ROOT) ? path : rest;
}

/**
 * The files an address after `/decisions/` may name, the likelier first: the page tries the next only
 * when the first isn't there. An address already naming a decisions folder (an older link, a project's
 * decision) is that path first; a bare one is in the root's folder first.
 */
export function decisionPathsFor(slug: string): readonly [string, string] {
  return slug.startsWith(ROOT) || slug.includes("/" + ROOT)
    ? [slug, ROOT + slug]
    : [ROOT + slug, slug];
}
