// A repository's wiki, as its pages read it (program#395; design: program projects/design/wiki).
// The wiki of `owner/x` is the repository `owner/x.wiki` (plat-wiki), and its pages are GitHub's
// (product-head, #395): a page is a Markdown file on the default branch, addressed by its name, the
// file's name without `.md` (`/owner/x/wiki/Product-Status`), unique across the folders that may
// hold the files. Its title is that name with hyphens read as spaces. `Home` is the front page;
// `_Sidebar.md` and `_Footer.md` are the wiki's own. Pure functions over what the pages already
// read (the page's rendered HTML, the sidebar's source, the wiki's file list), so they cost no call
// of their own.
import {
  FOOTER,
  HOME,
  nameOfFile,
  nameOfTitle,
  type Resolved,
  resolveLink,
  SIDEBAR,
  titleOf,
  WikiIndex,
} from "@githost/repo/wiki-links";
import { repoPath } from "./format.ts";

// The name rules are the Repo object's (apps/repo/src/wiki/wiki-links.ts), so the pages, saves and
// MCP read a name alike; re-exported for the pages that import them from here.
export {
  FOOTER,
  HOME,
  nameOfFile,
  nameOfTitle,
  resolveLink,
  SIDEBAR,
  titleOf,
  WikiIndex,
};
export type { Resolved };

/** Whether a page's name can be a file's: with `.md`, at most 255 bytes, or the wiki can't be cloned. */
export const fits = (name: string): boolean =>
  new TextEncoder().encode(`${name}.md`).length <= 255;

/** Why a new page's name can't be used, or undefined when it can (GitHub's rule: no slash in a title). */
export function nameProblem(title: string): string | undefined {
  const t = title.trim();
  if (t.includes("/"))
    return "A page's title can't have a slash. Pages are organized in the sidebar.";
  // `.md` alone too: the name is what's before it, and a file called `.md` is no page.
  if (nameOfTitle(t) === "") return "Give the page a title.";
  if (t.startsWith("_"))
    return "A title starting with _ is the wiki's own (_Sidebar, _Footer).";
  if (!fits(nameOfTitle(t))) return "That title is too long.";
  return undefined;
}

/** Whether an edit's form gives the page another name: its title typed differently. */
export const renames = (from: string, typed: string): boolean =>
  nameOfTitle(typed) !== nameOfTitle(titleOf(from));

/** The repository that holds `repo`'s wiki. */
export const wikiRepo = (repo: string): string => `${repo}.wiki`;

const seg = (name: string) => encodeURIComponent(name === "" ? HOME : name);
/** Whether a name is the wiki's own sidebar or footer: written like a page, and shown on every one. */
export const isOwn = (name: string): boolean =>
  name === SIDEBAR || name === FOOTER;
/** The URL of a page: `/owner/x/wiki/Product-Status`; Home is the wiki's own root, where its sidebar and footer read too. */
export function wikiPath(repo: string, name = HOME): string {
  const base = `${repoPath(repo)}/wiki`;
  return name === HOME || name === "" || isOwn(name)
    ? base
    : `${base}/${seg(name)}`;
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
/** An edit from a list of the whole wiki's, which doesn't say which page it changed. */
export const wikiChangePath = (repo: string, sha: string): string =>
  `${repoPath(repo)}/wiki/_compare/${encodeURIComponent(sha)}`;
/** A page's file as its record's links carry it once the page is gone, when no list says where it was. */
export const withFile = (path: string, file: string | undefined): string =>
  file === undefined
    ? path
    : `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams({ file }).toString()}`;
/** Two versions of a page, older first, as GitHub's `/wiki/<Name>/_compare/<a>...<b>`. */
export const wikiComparePath = (
  repo: string,
  name: string,
  from: string,
  to: string,
): string => `${repoPath(repo)}/wiki/${seg(name)}/_compare/${from}...${to}`;
/** A page as it was at a commit, as GitHub's `/wiki/<Name>/<sha>`. */
export const wikiVersionPath = (
  repo: string,
  name: string,
  sha: string,
): string => `${repoPath(repo)}/wiki/${seg(name)}/${sha}`;
export const wikiNewPath = (repo: string, name?: string): string =>
  `${repoPath(repo)}/wiki/_new${name === undefined ? "" : `?${new URLSearchParams({ name }).toString()}`}`;
/** Where a link to a page nobody has written goes: to start it, or to say so to a reader. */
const unwrittenPath = (
  o: { repo: string; canWrite: boolean },
  name: string,
): string => (o.canWrite ? wikiNewPath : wikiPath)(o.repo, name);
export const wikiPagesPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_pages`;
export const wikiRecentPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_history`;

export type WikiView =
  | "read"
  | "edit"
  | "history"
  | "compare"
  | "version"
  | "new"
  | "recent"
  | "change"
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
    parts.length === 2 &&
    !first.startsWith("_") &&
    second !== undefined &&
    /^[0-9a-f]{40}$/.test(second)
  )
    return {
      name: first.replace(/\.md$/i, ""),
      view: "version",
      arg: second,
    };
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
  // An edit by its commit alone: the page finds which of the wiki's pages it's of.
  if (parts.length === 2 && first === "_compare" && /^[0-9a-f]{40}$/.test(last))
    return { name: HOME, view: "change", arg: last };
  if (parts.length === 1 && first === "_pages")
    return { name: HOME, view: "pages", arg: undefined };
  if (first.startsWith("_") && !(isOwn(first) && second !== undefined))
    return null;
  const name = first.replace(/\.md$/i, "");
  if (second === undefined)
    return /\.md$/i.test(first)
      ? { name, view: "read", arg: undefined, moved: true }
      : { name, view: "read", arg: undefined };
  if (parts.length === 2 && second === "_edit")
    return { name, view: "edit", arg: undefined };
  if (parts.length === 2 && second === "_history")
    return { name, view: "history", arg: undefined };
  // Without versions it's where a page's history sends the two it chose.
  if (parts.length <= 3 && second === "_compare")
    return { name, view: "compare", arg: third };
  return null;
}

const escape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * `[[Page]]` and `[[Page|words]]` in a page's rendered HTML, made links: to the page when it's
 * written, and a quiet link that starts it when it isn't (`wk-new`). Someone who can't write it gets
 * the page's own address instead, which says it isn't written. Text inside code, a pre or a link is
 * left alone. The engine renders the page as a README (sanitized), so the brackets arrive
 * as text, with `|` as written.
 */
export function wikiLinks(
  html: string,
  o: { repo: string; index: WikiIndex; canWrite: boolean },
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
          return `<a class="wk-link wk-new" href="${escape(unwrittenPath(o, r.missing))}" title="Not written yet${o.canWrite ? ": create it" : ""}">${shown}</a>`;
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
  o: { repo: string; index: WikiIndex; canWrite: boolean },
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
        href: "name" in r ? wikiPath(o.repo, name) : unwrittenPath(o, name),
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

/** A page's Markdown with its links to `from` giving `to`: `[[From]]`, `[[From|words]]` and `[words](From)`. */
export function renameLinks(src: string, from: string, to: string): string {
  const is = (target: string) =>
    nameOfTitle(target).toLowerCase() === from.toLowerCase();
  return src
    .replace(
      /\[\[([^\]|]+?)(\|[^\]]+)?\]\]/g,
      (all, target: string, words: string | undefined) =>
        is(target) ? `[[${titleOf(to)}${words ?? ""}]]` : all,
    )
    .replace(
      /\]\(([^)\s#]+)(#[^)\s]*)?\)/g,
      (all, url: string, hash: string | undefined) => {
        if (/^[a-z]+:|^\//i.test(url) || !URL.canParse(url, "http://x/"))
          return all;
        let path: string;
        try {
          path = decodeURIComponent(url);
        } catch {
          return all;
        }
        if (!is(path)) return all;
        const folder = url.slice(0, url.lastIndexOf("/") + 1);
        return `](${folder}${encodeURIComponent(to)}${/\.md$/i.test(url) ? ".md" : ""}${hash ?? ""})`;
      },
    );
}

/** The files a wiki holds that were written as pages in a format githost doesn't show. */
export const otherFormats = (paths: readonly string[]): string[] =>
  paths.filter((p) =>
    /\.(?:markdown|mdown|mkdn?|textile|rst|rest|asciidoc|adoc|asc|mediawiki|wiki|org|creole|pod|rdoc)$/i.test(
      p,
    ),
  );
