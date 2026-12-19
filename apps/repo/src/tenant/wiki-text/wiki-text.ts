// The wiki-text aspect's types: the Tenant's repositories' wiki pages, as their streams send them, for
// searches across wikis (program#442, notebooks/wiki-search.md).

/** One page as its repository's stream carries it. */
interface Page {
  readonly repoId: number;
  /** Its file in the wiki's repository, ending .md. */
  readonly path: string;
  readonly title: string;
  /** At most SEARCH_TEXT characters, its Markdown's words. */
  readonly text: string;
  /** The commit that last changed it, where that's known exactly; null otherwise. */
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
}

export type { Page };
