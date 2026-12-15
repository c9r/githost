// How much diff a page of Files changed draws inline: a file's patch past DIFF_LINES_FILE lines, or
// past the page's DIFF_LINES_PAGE once earlier files have spent it, is held back, and the file
// says so with a "Load diff" link that draws it on its own (`?file=<path>`). A page never draws an
// unbounded amount, however a pull request is shaped; the files themselves are paged by the read.

import type { PullFile } from "./collab";

/** The most patch lines one file draws inline. */
export const DIFF_LINES_FILE = 500;
/** The most patch lines one page draws inline, across its files. */
export const DIFF_LINES_PAGE = 3000;

/** A file as the page draws it: `held` when its patch is left out to keep the page in budget. */
export type BudgetedFile = PullFile & { held?: "large" | "page" | undefined };

const linesOf = (patch: string): number => patch.split("\n").length;

/**
 * The page's files with their patches drawn while the budget lasts. `open` names the file the
 * viewer asked to load: it's drawn whatever its size, and spends nothing.
 */
export function budgeted(
  files: readonly PullFile[],
  open: string | undefined,
): BudgetedFile[] {
  let spent = 0;
  return files.map((f): BudgetedFile => {
    if (f.patch === undefined || f.filename === open) return f;
    const n = linesOf(f.patch);
    const held: BudgetedFile["held"] =
      n > DIFF_LINES_FILE
        ? "large"
        : spent + n > DIFF_LINES_PAGE
          ? "page"
          : undefined;
    if (held === undefined) {
      spent += n;
      return f;
    }
    const { patch: _patch, hl: _hl, ...rest } = f;
    return { ...rest, held };
  });
}
