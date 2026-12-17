// A repository's wiki, as its pages read it (program#395; design: program projects/design/wiki).
// The wiki of `owner/x` is the repository `owner/x.wiki` (plat-wiki), and its pages are GitHub's
// (product-head, #395): a page is a Markdown file on the default branch, addressed by its name, the
// file's name without `.md` (`/owner/x/wiki/Product-Status`), unique across the folders that may
// hold the files. Its title is that name with hyphens read as spaces. `Home` is the front page;
// `_Sidebar.md` and `_Footer.md` are the wiki's own. Pure functions over what the pages already
// read (the page's rendered HTML, the sidebar's source, the wiki's file list), so they cost no call
// of their own.
import { repoPath } from "./format.ts";

/** The repository that holds `repo`'s wiki. */
export const wikiRepo = (repo: string): string => `${repo}.wiki`;

/** Files the wiki keeps for itself: read, never listed as pages. */
export const SIDEBAR = "_Sidebar";
export const FOOTER = "_Footer";
export const HOME = "Home";

const seg = (name: string) => encodeURIComponent(name === "" ? HOME : name);
/** The URL of a page: `/owner/x/wiki/Product-Status`; Home is the wiki's own root. */
export function wikiPath(repo: string, name = HOME): string {
  const base = `${repoPath(repo)}/wiki`;
  return name === HOME || name === "" ? base : `${base}/${seg(name)}`;
}
/** A page's own views: its history and its edit form, as GitHub's `/wiki/<Name>/_history`. */
export const wikiView = (
  repo: string,
  name: string,
  view: "_history" | "_edit",
): string => `${repoPath(repo)}/wiki/${seg(name)}/${view}`;
/** One edit to a page, read as what it changed. */
export const wikiEditPath = (repo: string, name: string, sha: string): string =>
  `${repoPath(repo)}/wiki/${seg(name)}/_compare/${encodeURIComponent(sha)}`;
export const wikiNewPath = (repo: string, name?: string): string =>
  `${repoPath(repo)}/wiki/_new${name === undefined ? "" : `?${new URLSearchParams({ name }).toString()}`}`;
export const wikiPagesPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_pages`;
export const wikiRecentPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_history`;

export type WikiView =
  | "read"
  | "edit"
  | "history"
  | "compare"
  | "new"
  | "recent"
  | "pages";
/** The wiki's own views, and a page's, from a URL's segments; null for an address that's none of them. */
export interface WikiRoute {
  name: string;
  view: WikiView;
  arg: string | undefined;
  /** A link written as a file's path (`product/Product-Plan.md`, as a page's relative links render): read at the page's own address. */
  moved?: true;
}
export function routeOf(param: string | undefined): WikiRoute | null {
  const parts = (param ?? "").split("/").filter((p) => p !== "");
  const [first, second, third] = parts;
  if (first === undefined) return { name: HOME, view: "read", arg: undefined };
  const last = parts.at(-1) ?? first;
  if (
    parts.length > 1 &&
    parts.every((p) => !p.startsWith("_") && p !== "." && p !== "..")
  )
    return {
      name: last.replace(/\.md$/i, ""),
      view: "read",
      arg: undefined,
      moved: true,
    };
  if (parts.length === 1 && first === "_new")
    return { name: HOME, view: "new", arg: undefined };
  if (parts.length === 1 && first === "_history")
    return { name: HOME, view: "recent", arg: undefined };
  if (parts.length === 1 && first === "_pages")
    return { name: HOME, view: "pages", arg: undefined };
  if (first.startsWith("_")) return null;
  const name = first.replace(/\.md$/i, "");
  if (second === undefined)
    return /\.md$/i.test(first)
      ? { name, view: "read", arg: undefined, moved: true }
      : { name, view: "read", arg: undefined };
  if (parts.length === 2 && second === "_edit")
    return { name, view: "edit", arg: undefined };
  if (parts.length === 2 && second === "_history")
    return { name, view: "history", arg: undefined };
  if (parts.length === 3 && second === "_compare" && third !== undefined)
    return { name, view: "compare", arg: third };
  return null;
}

/** The page a file is (its name), or undefined for a file that isn't a page (an image, `_Sidebar.md`). */
export function nameOfFile(path: string): string | undefined {
  if (!/\.md$/i.test(path)) return undefined;
  const name = (path.split("/").at(-1) ?? path).replace(/\.md$/i, "");
  return name === "" || name.startsWith("_") ? undefined : name;
}
/** A page's title as people read it: its name, with GitHub's hyphens read as spaces. */
export const titleOf = (name: string): string => name.replace(/-/g, " ");
/** The name a title or a link's target is written as: spaces become hyphens, a folder and `.md` drop. */
export const nameOfTitle = (title: string): string =>
  (title.trim().split("/").at(-1) ?? "")
    .replace(/\.md$/i, "")
    .trim()
    .replace(/\s+/g, "-");

/**
 * The wiki's pages by name, each to its file: one walk of the file list the page already read.
 * A name is unique across folders (#395); where two files share one anyway, the one nearer the
 * root wins, then the first by path, so the answer doesn't change from read to read.
 */
export class WikiIndex {
  readonly files: ReadonlyMap<string, string>;
  /** `_Sidebar.md` and `_Footer.md`, wherever they are (the root's first). */
  readonly own: ReadonlyMap<string, string>;
  private readonly folded: ReadonlyMap<string, string>;
  constructor(paths: readonly string[]) {
    const files = new Map<string, string>();
    const own = new Map<string, string>();
    const depth = (p: string) => p.split("/").length;
    const order = [...paths].sort((a, b) =>
      depth(a) !== depth(b) ? depth(a) - depth(b) : a.localeCompare(b),
    );
    for (const p of order) {
      const base = (p.split("/").at(-1) ?? p).replace(/\.md$/i, "");
      if (!/\.md$/i.test(p)) continue;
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
const fold = (name: string) => name.toLowerCase();

/** Where `[[target]]` goes: the page it names, by name as GitHub resolves it, or one not written yet. */
export type Resolved = { name: string } | { missing: string };
export function resolveLink(target: string, index: WikiIndex): Resolved {
  const want = nameOfTitle(target);
  if (want === "" || want === HOME) return { name: HOME };
  const found = index.find(want);
  return found !== undefined ? { name: found } : { missing: want };
}

const escape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * `[[Page]]` and `[[Page|words]]` in a page's rendered HTML, made links: to the page when it's
 * written, and a quiet link that starts it when it isn't (`wk-new`). Text inside code, a pre or a
 * link is left alone. The engine renders the page as a README (sanitized), so the brackets arrive
 * as text, with `|` as written.
 */
export function wikiLinks(
  html: string,
  o: { repo: string; index: WikiIndex },
): string {
  let depth = 0; // inside <code>, <pre> or <a>
  return html.replace(
    /(<\/?(?:code|pre|a)\b[^>]*>)|([^<]+)/gi,
    (all, tag: string | undefined, text: string | undefined) => {
      if (tag !== undefined) {
        depth += tag.startsWith("</") ? -1 : 1;
        return tag;
      }
      if (depth > 0 || text === undefined || !text.includes("[[")) return all;
      return text.replace(
        /\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g,
        (_, target: string, words: string | undefined) => {
          const plain = target.replace(/&amp;/g, "&");
          const shown = words ?? plain.trim();
          const r = resolveLink(plain, o.index);
          if ("name" in r)
            return `<a class="wk-link" href="${escape(wikiPath(o.repo, r.name))}">${shown}</a>`;
          return `<a class="wk-link wk-new" href="${escape(wikiNewPath(o.repo, r.missing))}" title="Not written yet: start it">${shown}</a>`;
        },
      );
    },
  );
}

/** One entry of the wiki's navigation: a page (or a link out), with the pages nested under it. */
export interface NavItem {
  label: string;
  /** Empty for a label that groups without linking. */
  href: string;
  /** The page it is, when it's a page of this wiki. */
  name: string | undefined;
  kids: NavItem[];
}
export interface NavGroup {
  /** The group's heading; undefined for the items before any heading. */
  label: string | undefined;
  items: NavItem[];
}

/**
 * `_Sidebar.md` read as navigation (design: w1): a heading is a group, a list item that's a link
 * is an entry (`[[Page]]`, `[[Page|words]]` or `[words](Page-Name)`), and a nested list is the
 * pages under it, a section that opens: the sidebar is how a wiki is organized, as on GitHub.
 * Lines that are neither are left out. Undefined when it has no entries at all, so the page lists
 * the wiki's pages instead.
 */
export function sidebarNav(
  src: string,
  o: { repo: string; index: WikiIndex },
): NavGroup[] | undefined {
  const groups: NavGroup[] = [{ label: undefined, items: [] }];
  const stack: { indent: number; item: NavItem }[] = [];
  let entries = 0;
  for (const line of src.split(/\r?\n/)) {
    const head =
      /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line) ?? /^\*\*(.+)\*\*\s*$/.exec(line);
    if (head !== null) {
      groups.push({ label: (head[1] ?? "").replace(/[*_`]/g, ""), items: [] });
      stack.length = 0;
      continue;
    }
    const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (li === null) continue;
    const indent = (li[1] ?? "").replace(/\t/g, "    ").length;
    const body = (li[2] ?? "").trim();
    const wiki = /^\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/.exec(body);
    const md = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(body);
    let item: NavItem | undefined;
    if (wiki !== null) {
      const target = wiki[1] ?? "";
      const r = resolveLink(target, o.index);
      const name = "name" in r ? r.name : r.missing;
      item = {
        label: wiki[2] ?? target.trim(),
        href: "name" in r ? wikiPath(o.repo, name) : wikiNewPath(o.repo, name),
        name,
        kids: [],
      };
    } else if (md !== null) {
      const url = md[2] ?? "";
      const local = !/^[a-z]+:|^\/|^#/i.test(url);
      const name = local
        ? (o.index.find(decodeURIComponent(url)) ??
          nameOfTitle(decodeURIComponent(url)))
        : undefined;
      item = {
        label: md[1] ?? url,
        href: name !== undefined ? wikiPath(o.repo, name) : url,
        name,
        kids: [],
      };
    } else if (body !== "") {
      // A plain item with a list under it is a section's label: it groups, it doesn't link.
      item = {
        label: body.replace(/[*_`]/g, ""),
        href: "",
        name: undefined,
        kids: [],
      };
    }
    if (item === undefined) continue;
    entries += item.href === "" ? 0 : 1;
    while (stack.length > 0 && (stack.at(-1)?.indent ?? -1) >= indent)
      stack.pop();
    const parent = stack.at(-1)?.item;
    if (parent !== undefined) parent.kids.push(item);
    else groups.at(-1)?.items.push(item);
    stack.push({ indent, item });
  }
  if (entries === 0) return undefined;
  return groups.filter((g) => g.items.length > 0);
}

/**
 * The wiki without a sidebar: Home, then every page by title, as GitHub lists a wiki's pages. Not
 * by recent edits: a list that reorders itself every time someone writes can't be learned.
 */
export function pagesNav(index: WikiIndex, repo: string): NavGroup[] {
  const item = (n: string): NavItem => ({
    label: titleOf(n),
    href: wikiPath(repo, n),
    name: n,
    kids: [],
  });
  const rest = index.names
    .filter((n) => n !== HOME)
    .sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
  const items = [
    ...(index.files.has(HOME) ? [item(HOME)] : []),
    ...rest.map(item),
  ];
  return items.length === 0 ? [] : [{ label: undefined, items }];
}

/** Previous and next in the navigation's reading order, for the foot of a page. */
export function neighbors(
  groups: readonly NavGroup[],
  name: string,
): { prev: NavItem | undefined; next: NavItem | undefined } {
  const flat: NavItem[] = [];
  const walk = (items: readonly NavItem[]) => {
    for (const i of items) {
      if (
        i.name !== undefined &&
        i.href !== "" &&
        !i.href.includes("/wiki/_new")
      )
        flat.push(i);
      walk(i.kids);
    }
  };
  for (const g of groups) walk(g.items);
  const at = flat.findIndex((i) => i.name === name);
  if (at < 0) return { prev: undefined, next: undefined };
  return { prev: flat[at - 1], next: flat[at + 1] };
}

/** Whether an entry holds the current page, so its section opens. */
export const holds = (item: NavItem, name: string): boolean =>
  item.name === name || item.kids.some((k) => holds(k, name));
