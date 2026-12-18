// The documentation's folders, in the order the nav shows them (githost-product's order: a reader
// starts, then runs a program, then uses githost day to day; the reference and operators follow).
// Shared by the pages (prerendered) and search (on demand); no astro:content here, so importing it
// from a server route doesn't bundle the docs into the Worker.

export interface Section {
  /** The folder under docs/, and the first segment of the page's URL. */
  key: string;
  label: string;
}

export const SECTIONS: readonly Section[] = [
  { key: "start", label: "Quickstarts" },
  { key: "program", label: "Programs" },
  { key: "using", label: "Using githost" },
  { key: "api", label: "API" },
  { key: "selfhost", label: "Self-hosting" },
  { key: "contributing", label: "Contributing" },
];

/**
 * Pages that moved, old id → where they went (a page id, with a #fragment where the old page became
 * a section of another). Every /docs address ever published keeps working: a moved page is no
 * longer prerendered, so its address reaches the middleware, which answers 301 here instead of the
 * docs 404. A fragment on the old address carries over (browsers keep it across a redirect whose
 * Location has none), and sections moved whole keep their headings, so deep links still land.
 * test/docs.test.ts checks that every target exists and no old id is a page again.
 */
export const MOVED: Readonly<Record<string, string>> = {
  // The MCP guide and its reference, one page beside the API's other interfaces (2026-12-13).
  "using/mcp": "api/mcp",
  // The operator's errors, a section of the one Troubleshooting page (2026-12-13).
  "selfhost/troubleshooting": "using/troubleshooting#running-your-own-instance",
  // A human's account is a user, so the quickstart is for users (2026-12-14).
  "start/person": "start/user",
  // Every repository's Overview, no longer a "program's record" a config switches on (2026-12-14).
  "using/record": "using/overview",
  // A repository's mod and its hooks, named for what a mod is rather than one thing a hook does (2026-12-16).
  "using/hooks": "using/mods",
  // Decision files gone: an agent asks on the issue, and a person answers in a comment (2026-12-16).
  "program/decisions": "using/agents#talk-to-it",
  // Decisions and delegation gone: a question is an issue, a comment, a mention or a review request (2026-12-17).
  "api/decisions": "using/agents#talk-to-it",
};

/**
 * Where a /docs path that isn't a page goes instead, or undefined. A page that moved goes where it
 * went. A page's file name, `/docs/using/mods.md`, goes to the page: it's what the page's footer
 * names and what people coming from GitHub write (`index.md` is its folder's page).
 */
export function movedTo(path: string): string | undefined {
  const bare = path.replace(/^\/docs\/?/, "").replace(/(?:\.html|\/)$/, "");
  const file = /\.md$/i.test(bare);
  const folder = bare.replace(/\.md$/i, "").replace(/(?:^|\/)index$/i, "");
  const id = !file ? bare : folder === "" ? "index" : folder;
  const to = MOVED[id];
  if (to === undefined) return file ? docsHref(id) : undefined;
  const [page = "", fragment] = to.split("#");
  return docsHref(page) + (fragment === undefined ? "" : `#${fragment}`);
}

/** A page id's section: its folder, or undefined for docs/index.md and pages at the root. */
export function sectionOf(id: string): Section | undefined {
  const key = id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
  return SECTIONS.find((s) => s.key === key);
}

/** A page's URL from its id (`index` → /docs, `selfhost` → /docs/selfhost). */
export const docsHref = (id: string): string =>
  id === "index" ? "/docs" : `/docs/${id}`;

/** githost's upstream repository: the source link's default. */
export const UPSTREAM_REPO = "https://github.com/githostai/githost";

/**
 * Where this instance's source is browsed (the source and "Suggest a change" links on every docs
 * page). The docs are prerendered, so it's fixed at build: `pnpm selfhost` builds the web UI with
 * PUBLIC_SOURCE_REPO from githost.config.jsonc's `sourceRepo`, and upstream's otherwise.
 */
// Vite replaces import.meta.env at build. When node runs this module directly (apps/web's tests)
// there is none, so it's read as possibly absent.
const buildEnv = (): Partial<ImportMetaEnv> | undefined => import.meta.env;
const fromBuild: string | undefined = buildEnv()?.PUBLIC_SOURCE_REPO;
export const SOURCE_REPO =
  fromBuild !== undefined && fromBuild !== ""
    ? fromBuild.replace(/\/+$/, "")
    : UPSTREAM_REPO;
