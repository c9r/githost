// The documentation (/docs): githost's own docs/ folder at the repository root, the Markdown people
// and agents also read in the file view, and ARCHITECTURE.md, which stays at the root (its anchors
// are cited across the program). lib/docs/ builds the pages; lib/docs/loader.ts says why it isn't
// Astro's glob loader.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";
import { fileURLToPath } from "node:url";
import { docsLoader, markdownFiles } from "./lib/docs/loader";

const root = fileURLToPath(new URL("../../..", import.meta.url));

const docs = defineCollection({
  loader: docsLoader({
    root,
    // docs/API.md and docs/api/record.md list where old API sections went, for the file view only.
    files: () => [
      ...markdownFiles(root, "docs", ["screenshots", "shots"]).filter(
        (f) => f !== "docs/API.md" && f !== "docs/api/record.md",
      ),
      "ARCHITECTURE.md",
    ],
    // A page's id is its path under docs/ without `.md`, `index` naming its folder.
    id: (f) => {
      if (f === "ARCHITECTURE.md") return "contributing/architecture";
      const id = f
        .replace(/^docs\//, "")
        .replace(/\.md$/, "")
        .replace(/(^|\/)index$/, "");
      return id !== "" ? id : "index";
    },
    defaults: (f) =>
      f === "ARCHITECTURE.md"
        ? {
            title: "Architecture",
            description:
              "How githost works: its eight Workers, who owns which data, how a push, a clone, a CI run and a notification travel, and what runs in a Container.",
            order: 1,
          }
        : {},
  }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    /** Position within its folder (the folder's index is first). */
    order: z.number().default(100),
  }),
});

// The changelog (/changelog): one Markdown file per change a person or an agent would notice
// (githost-product's rule, project/product notebooks/changelog-2026-12-13.md), named
// <yyyy-mm-dd>-<slug>.md. lib/changelog.ts derives the days, their numbers and the totals.
const changelog = defineCollection({
  loader: glob({ pattern: "*.md", base: "./src/content/changelog" }),
  schema: z.object({
    title: z.string(),
    /** The day it became usable on main. */
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** Its place within its day, 1 the newest. */
    order: z.number().int().positive(),
    docs: z.object({ href: z.string(), label: z.string() }).optional(),
    /** A picture in public/changelog/: <name>.light.webp and <name>.dark.webp, at 2x. */
    shot: z
      .object({
        name: z.string().regex(/^[a-z0-9-]+$/),
        alt: z.string().min(1),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        /** A phone's screen, or a detail of a page: shown at most a phone's width, not the column's. */
        narrow: z.boolean().default(false),
      })
      .optional(),
  }),
});

export const collections = { docs, changelog };
