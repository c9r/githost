// Watching from a page: the glob comes from what the person is looking at (a file is its path, a
// folder or project everything under it, the repository's top everything), on the branch they're
// viewing when it isn't the default; nobody types one. docs/api/record.md "Watches".
import type { Watch } from "./api";

/** What a page watches: a file's path, or everything under a folder, `dir/**` ("" is the whole
 * repository: `**`), as the API keeps it (it writes a trailing `dir/` as `dir/**`). */
export const fileGlob = (path: string): string => path;
export const folderGlob = (path: string): string =>
  path === "" ? "**" : `${path.replace(/\/+$/, "")}/**`;
/** A glob as the API keeps it: `dir/` is `dir/**`. */
const kept = (g: string): string => (g.endsWith("/") ? `${g}**` : g);

/** The ref a watch from this page follows: none (the default branch, whichever it is) when the
 * page shows the default branch, else the branch shown. */
export function watchRef(
  shown: string,
  defaultBranch: string | null,
): string | undefined {
  const short = (r: string) => r.replace(/^refs\/heads\//, "");
  return shown === "" ||
    defaultBranch === null ||
    short(shown) === short(defaultBranch)
    ? undefined
    : short(shown);
}

/** The viewer's watch covering exactly this glob on this branch, made here or anywhere else (MCP,
 * the API). A watch with no ref follows the default branch (`base`, as the page knows it), so one
 * made on a folder page (no ref) and one from a file page that named `main` are the same watch. */
export function findWatch<
  W extends Pick<Watch, "ref"> & { readonly paths: readonly string[] },
>(
  watches: readonly W[],
  glob: string,
  ref: string | undefined,
  base: string,
): W | undefined {
  const short = (r: string) => r.replace(/^refs\/heads\//, "");
  return watches.find((w) => {
    return (
      w.paths.some((p) => kept(p) === kept(glob)) &&
      short(w.ref ?? base) === short(ref ?? base)
    );
  });
}

/** A watch id for a glob on a branch, the same every time, within the API's 64 characters: a
 * readable slug of the path and a short hash that tells apart what the slug folds together. */
export function watchId(glob: string, ref: string | undefined): string {
  const key = `${ref ?? ""}\u0000${glob}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++)
    h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  const slug = glob
    .replace(/\*\*/g, "all")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${slug !== "" ? slug : "all"}-${h.toString(16).padStart(8, "0")}`.replace(
    /^[._-]+/,
    "",
  );
}

/** A page's own path from a form's `back`, or undefined: only a path on this site, never a URL elsewhere. */
export function backPath(back: string): string | undefined {
  return back.startsWith("/") && !back.startsWith("//") && !back.includes("\\")
    ? back
    : undefined;
}

/** Whether a page's ref can be watched: a branch, not a commit someone linked to. */
export const watchable = (shown: string): boolean =>
  !/^[0-9a-f]{7,40}$/i.test(shown);
