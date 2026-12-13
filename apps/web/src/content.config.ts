// The documentation (/docs): githost's own docs/ folder at the repository root, the Markdown people
// and agents also read in the file view, and ARCHITECTURE.md, which stays at the root (its anchors
// are cited across the program). lib/docs/ builds the pages; lib/docs/loader.ts says why it isn't
// Astro's glob loader.
import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { fileURLToPath } from "node:url";
import { docsLoader, markdownFiles } from "./lib/docs/loader";

const root = fileURLToPath(new URL("../../..", import.meta.url));

const docs = defineCollection({
  loader: docsLoader({
    root,
    // docs/API.md is the list of where the old API sections went, for the file view only.
    files: () => [
      ...markdownFiles(root, "docs", ["screenshots", "shots"]).filter(
        (f) => f !== "docs/API.md",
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
              "Modules, routes, Durable Objects and storage: how githost is built, and where the Worker and Container line falls.",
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

export const collections = { docs };
