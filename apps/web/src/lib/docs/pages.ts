// The documentation as pages: the docs collection (githost's docs/ folder) and ARCHITECTURE.md,
// ordered into the nav, each page's article transformed (lib/docs/html.ts). Build time only: the
// docs routes are prerendered, so nothing here runs in the Worker.
import { getCollection } from "astro:content";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Section,
  SECTIONS,
  SOURCE_REPO,
  docsHref,
  sectionOf,
} from "./sections.ts";
import { type Shot, transform } from "./html.ts";

export interface Heading {
  depth: number;
  slug: string;
  text: string;
}

export interface Page {
  id: string;
  href: string;
  /** Nav label (front matter `title`). */
  title: string;
  /** The page's h1, as written in the file. */
  heading: string;
  description: string;
  /** Undefined for the docs home. */
  section: Section | undefined;
  order: number;
  /** The file, relative to the repository root. */
  source: string;
  html: string;
  /** The h1's id, kept on the article so links to the page's title still land. */
  anchor: string | undefined;
  headings: Heading[];
}

export interface NavGroup {
  section: Section;
  pages: Page[];
}

/** A shot in docs/shots/shots.json, written by `pnpm docs:shots`. */
interface ShotEntry {
  width: number;
  height: number;
  /** Whether it has the 390px cuts. */
  phone: boolean;
}
// The build runs in apps/web (Astro's root).
const SHOTS_DIR = join(process.cwd(), "../../docs/shots");
/** The manifest, read once and checked entry by entry: none yet (before the first
 *  `pnpm docs:shots`) is an empty one; an entry of the wrong shape is a shot that doesn't exist. */
const shotManifest = (): Map<string, ShotEntry> => {
  const file = join(SHOTS_DIR, "shots.json");
  const out = new Map<string, ShotEntry>();
  if (!existsSync(file)) return out;
  const json: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof json !== "object" || json === null) return out;
  for (const [name, v] of Object.entries(json)) {
    if (typeof v !== "object" || v === null) continue;
    const { width, height, phone } = v as Record<string, unknown>;
    if (typeof width === "number" && typeof height === "number")
      out.set(name, { width, height, phone: phone === true });
  }
  return out;
};

/** The processor's headings (`rendered.metadata.headings`, which Astro types as unknown). */
const headingsOf = (v: unknown): Heading[] =>
  Array.isArray(v)
    ? v.flatMap((h: unknown) => {
        if (typeof h !== "object" || h === null) return [];
        const { depth, slug, text } = h as Record<string, unknown>;
        return typeof depth === "number" &&
          typeof slug === "string" &&
          typeof text === "string"
          ? [{ depth, slug, text }]
          : [];
      })
    : [];

let cache: Promise<Page[]> | undefined;

/** Every page, in reading order: the docs home, then each section's pages (its index first). */
export function allPages(): Promise<Page[]> {
  cache ??= load();
  return cache;
}

async function load(): Promise<Page[]> {
  const docs = await getCollection("docs");
  const shots = shotManifest();
  const raw = docs.map((e) => {
    // lib/docs/loader.ts sets both on every entry; Astro's type leaves them optional.
    if (e.filePath === undefined || e.rendered === undefined)
      throw new Error(`docs: ${e.id} has no file or no rendered HTML`);
    return { id: e.id, data: e.data, source: e.filePath, rendered: e.rendered };
  });
  const bySource = new Map(raw.map((r) => [r.source, docsHref(r.id)]));
  const missing: string[] = [];
  const pages: Page[] = raw.map((r) => {
    const t = transform(r.rendered.html, {
      source: r.source,
      page: (p) => bySource.get(p),
      shot: (name): Shot | undefined => {
        const s = shots.get(name);
        if (s === undefined) return undefined;
        // A shot has a light and a dark cut (and phone cuts when it says so), or it doesn't exist:
        // the page must follow the reader's theme (the owner).
        const cuts = [
          "light",
          "dark",
          ...(s.phone ? ["light.390", "dark.390"] : []),
        ];
        if (
          !cuts.every((c) => existsSync(join(SHOTS_DIR, `${name}.${c}.webp`)))
        )
          return undefined;
        const u = (cut: string) => `/docs/shots/${name}.${cut}.webp`;
        return {
          light: u("light"),
          dark: u("dark"),
          phone: s.phone
            ? { light: u("light.390"), dark: u("dark.390") }
            : undefined,
          width: s.width,
          height: s.height,
        };
      },
      repoFile: (p) => `${SOURCE_REPO}/blob/main/${p}`,
    });
    for (const s of t.missingShots)
      missing.push(
        `${r.source} names shots/${s}.webp, which isn't in docs/shots with a light and a dark cut (pnpm docs:shots makes them)`,
      );
    const headings = headingsOf(r.rendered.metadata?.headings).filter(
      (h) => h.depth > 1,
    );
    return {
      id: r.id,
      href: docsHref(r.id),
      title: r.data.title,
      heading: t.title ?? r.data.title,
      description: r.data.description,
      section: sectionOf(r.id),
      order: r.id === sectionOf(r.id)?.key ? -1 : r.data.order,
      source: r.source,
      html: t.html,
      anchor: t.anchor,
      headings,
    };
  });
  // Not fatal here: `pnpm docs:shots` builds and serves githost to take the shots, so the build must
  // work before they exist. The page shows the shot's words in their place, and the check fails
  // (scripts/docs-shots.ts --check, run by apps/web's tests).
  if (missing.length > 0)
    console.warn(`docs: missing shots:\n  ${missing.join("\n  ")}`);
  const home = pages.filter((p) => p.section === undefined);
  const rest = SECTIONS.flatMap((s) =>
    pages
      .filter((p) => p.section?.key === s.key)
      .sort((a, b) =>
        a.order !== b.order
          ? a.order - b.order
          : a.title.localeCompare(b.title),
      ),
  );
  return [...home, ...rest];
}

/** The nav: each section that has pages, in SECTIONS order. */
export async function nav(): Promise<NavGroup[]> {
  const pages = await allPages();
  return SECTIONS.map((section) => ({
    section,
    pages: pages.filter((p) => p.section?.key === section.key),
  })).filter((g) => g.pages.length > 0);
}
