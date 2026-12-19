// The names a wiki's pages had before they were renamed here (program#395): `_Renamed.md`, the wiki's
// own file, one line a rename, oldest first, written in the rename's own commit. So an old address
// leads to the page however long ago it was renamed, and the page's history says what it was called.
// It's Markdown, so it reads and merges as anything else in the wiki; a line that isn't one of these
// is left alone.
import { nameOfTitle, titleOf } from "./wiki.ts";

export const RENAMED = "_Renamed.md";

export interface Rename {
  from: string;
  to: string;
}

const LINE = /^\s*[-*+]\s+(.+?) is now \[\[([^\]|]+)\]\]\s*$/;

export function renamesOf(text: string): Rename[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = LINE.exec(line);
    return m === null
      ? []
      : [{ from: nameOfTitle(m[1] ?? ""), to: nameOfTitle(m[2] ?? "") }];
  });
}

/** The file with one more rename. */
export function addRename(text: string, from: string, to: string): string {
  const body =
    text.trim() === ""
      ? "Names this wiki's pages had before. githost reads this file so that old links still work.\n\n"
      : `${text.trimEnd()}\n`;
  return `${body}- ${titleOf(from)} is now [[${titleOf(to)}]]\n`;
}

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** The page `name` is now, through every rename since; undefined when it was never renamed or that page is gone. */
export function nowCalled(
  name: string,
  renames: readonly Rename[],
  find: (name: string) => string | undefined,
): string | undefined {
  let at = name;
  // A name can be used again, so its last rename is the one that counts, then only those after it.
  let after = renames.findLastIndex((r) => same(r.from, name));
  while (after !== -1) {
    at = renames[after]?.to ?? at;
    const next = renames.findIndex((r, i) => i > after && same(r.from, at));
    if (next === -1) break;
    after = next;
  }
  return same(at, name) ? undefined : find(at);
}

/** What a page was called before its last rename. */
export const onceCalled = (
  name: string,
  renames: readonly Rename[],
): string | undefined => renames.findLast((r) => same(r.to, name))?.from;
