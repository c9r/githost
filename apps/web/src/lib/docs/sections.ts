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
  { key: "start", label: "Start" },
  { key: "program", label: "Running a program" },
  { key: "using", label: "Using githost" },
  { key: "api", label: "API" },
  { key: "selfhost", label: "Self-hosting" },
  { key: "contributing", label: "Contributing" },
];

/** A page id's section: its folder, or undefined for docs/index.md and pages at the root. */
export function sectionOf(id: string): Section | undefined {
  const key = id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
  return SECTIONS.find((s) => s.key === key);
}

/** A page's URL from its id (`index` → /docs, `selfhost` → /docs/selfhost). */
export const docsHref = (id: string): string =>
  id === "index" ? "/docs" : `/docs/${id}`;

/** Where githost's own repository is browsed (the source link on every page). */
export const SOURCE_REPO = "https://github.com/c9r/githost";
