// A wiki's pages by name, as GitHub addresses them (product-head, program#395): a page is a Markdown
// file, named by the file's name without `.md` (`product/Product-Status.md` is `Product-Status`),
// wherever its folder. Its title is the name with hyphens read as spaces. `Home` is the front page;
// `_Sidebar.md` and `_Footer.md` are the wiki's own, never listed as pages.
//
// The one statement of those rules, shared by the Repo object's page index and saves, MCP's
// save_wiki_page and the web's pages (githost/wiki wrote them, apps/web's lib/wiki.ts; lifted here so
// each reads names alike). Pure functions over a file list the caller already holds: no call of their own.

/** Files the wiki keeps for itself: read, never listed as pages. */
const SIDEBAR = "_Sidebar";
const FOOTER = "_Footer";
const HOME = "Home";

/** The page a file is (its name), or undefined for a file that isn't a page (an image, `_Sidebar.md`). */
function nameOfFile(path: string): string | undefined {
  if (!/\.md$/i.test(path)) return undefined;
  const name = (path.split("/").at(-1) ?? path).replace(/\.md$/i, "");
  return name === "" || name.startsWith("_") ? undefined : name;
}

/** A page's title as people read it: its name, with GitHub's hyphens read as spaces. */
const titleOf = (name: string): string => name.replace(/-/g, " ");

/** The name a title or a link's target is written as: spaces become hyphens, a folder and `.md` drop. */
const nameOfTitle = (title: string): string =>
  (title.trim().split("/").at(-1) ?? "")
    .replace(/\.md$/i, "")
    .trim()
    .replace(/\s+/g, "-");

const fold = (name: string): string => name.toLowerCase();

/**
 * The wiki's pages by name, each to its file: one walk of a file list. A name is unique across
 * folders (#395); where two files share one anyway, the one nearer the root wins, then the first by
 * path, so the answer doesn't change from read to read.
 */
class WikiIndex {
  readonly files: ReadonlyMap<string, string>;
  /** `_Sidebar.md` and `_Footer.md`, wherever they are (the root's first). */
  readonly own: ReadonlyMap<string, string>;
  private readonly folded: ReadonlyMap<string, string>;

  constructor(paths: readonly string[]) {
    const files = new Map<string, string>();
    const own = new Map<string, string>();
    const depth = (p: string): number => p.split("/").length;
    const order = [...paths].sort((a, b) =>
      depth(a) !== depth(b) ? depth(a) - depth(b) : a < b ? -1 : a > b ? 1 : 0,
    );
    for (const p of order) {
      if (!/\.md$/i.test(p)) continue;
      const base = (p.split("/").at(-1) ?? p).replace(/\.md$/i, "");
      if (base === SIDEBAR || base === FOOTER) {
        if (!own.has(base)) own.set(base, p);
        continue;
      }
      const name = nameOfFile(p);
      if (name !== undefined && !files.has(name)) files.set(name, p);
    }
    const folded = new Map<string, string>();
    for (const n of files.keys()) {
      const k = fold(n);
      if (!folded.has(k)) folded.set(k, n);
    }
    this.files = files;
    this.own = own;
    this.folded = folded;
  }

  /** Every page's name. */
  get names(): string[] {
    return [...this.files.keys()];
  }

  /** The page a name or title means: exactly, else as GitHub reads it (spaces as hyphens, any case). */
  find(target: string): string | undefined {
    const want = nameOfTitle(target);
    if (this.files.has(want)) return want;
    return this.folded.get(fold(want));
  }

  /** The file holding a page; a page not written yet would be `<Name>.md` at the root. */
  fileOf(name: string): string {
    return this.files.get(name) ?? `${name}.md`;
  }
}

/** Where `[[target]]` goes: the page it names, by name as GitHub resolves it, or one not written yet. */
type Resolved = { readonly name: string } | { readonly missing: string };

function resolveLink(target: string, index: WikiIndex): Resolved {
  const want = nameOfTitle(target);
  if (want === "" || want === HOME) return { name: HOME };
  const found = index.find(want);
  return found !== undefined ? { name: found } : { missing: want };
}

/** A code search's query, kept to a wiki's pages: its Markdown files, less the wiki's own. */
const pagesOnly = (q: string): string =>
  `(${q}) extension:md -path:_Sidebar.md -path:_Footer.md -path:_Renamed.md`;

export type { Resolved };
export {
  FOOTER,
  HOME,
  SIDEBAR,
  WikiIndex,
  nameOfFile,
  nameOfTitle,
  pagesOnly,
  resolveLink,
  titleOf,
};
