// What a file's name settles in the editor, on the page and again as it's typed: whether there's a
// Preview, and the commit message offered.

/** A Markdown file, by its name. */
export const isMarkdown = (name: string): boolean =>
  /\.(md|markdown|mdown|mkdn|mkd)$/i.test(name.trim());

/**
 * The message a commit gets when nobody writes one. `was` is the path the file was opened at (""
 * for a new one), `dir` the folder the name is typed in.
 */
export function offeredMessage(was: string, dir: string, name: string): string {
  const typed = name.trim();
  if (typed === "") return was === "" ? "Create new file" : `Update ${was}`;
  const path = dir === "" ? typed : `${dir}/${typed}`;
  if (was === "") return `Create ${path}`;
  return path === was ? `Update ${was}` : `Rename ${was} to ${path}`;
}
