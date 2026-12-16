// A record file's page is under a route named for its folder: a decision's under `/decisions/`, an issue
// file's under `/issues/`. So a file in that folder at the repository's root is addressed without the
// folder's name again: `decisions/ship.md` is …/decisions/ship.md, not …/decisions/decisions/ship.md,
// and `issues/csv/quoting.md` is …/issues/csv/quoting.md. Every other path is addressed whole, a
// project's included.

/** The folders whose files have pages under a route of the same name. */
export type RecordFolder = "decisions" | "issues";

/** The part of a file's page address after `/<folder>/`, unencoded. */
export function pageSlug(folder: RecordFolder, path: string): string {
  const root = folder + "/";
  const rest = path.startsWith(root) ? path.slice(root.length) : path;
  // A rest that starts with the folder's name again, or names no file, keeps the whole path, so
  // every address reads back as one file first.
  return rest === "" || rest.startsWith(root) ? path : rest;
}

/**
 * The files an address after `/<folder>/` may name, the likelier first: a page tries the next only
 * when the first isn't there. An address already naming such a folder (an older link, a project's
 * file) is that path first; a bare one is in the root's folder first.
 */
export function pathsFor(
  folder: RecordFolder,
  slug: string,
): readonly [string, string] {
  const root = folder + "/";
  return slug.startsWith(root) || slug.includes("/" + root)
    ? [slug, root + slug]
    : [root + slug, slug];
}

/** A decision's page address after `/decisions/`. */
export const decisionSlug = (path: string): string =>
  pageSlug("decisions", path);

/** The decision files an address after `/decisions/` may name, the likelier first. */
export const decisionPathsFor = (slug: string): readonly [string, string] =>
  pathsFor("decisions", slug);

/** An issue file's page address after `/issues/`. */
export const issueSlug = (path: string): string => pageSlug("issues", path);

/** The issue files an address after `/issues/` may name, the likelier first. */
export const issuePathsFor = (slug: string): readonly [string, string] =>
  pathsFor("issues", slug);
