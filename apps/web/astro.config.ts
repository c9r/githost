import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import type { AstroIntegration } from "astro";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildIndex } from "./src/lib/docs/index-build";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** /docs: the search index as a module the Worker imports (no subrequest to read it), and the
 * docs' generated shots copied beside the prerendered pages as static assets (never bundled). */
const docs = (): AstroIntegration => ({
  name: "githost-docs",
  hooks: {
    "astro:config:setup": ({ updateConfig }) => {
      const id = "virtual:docs-search";
      updateConfig({
        vite: {
          plugins: [
            {
              name: "githost-docs-search",
              resolveId: (s: string) => (s === id ? `\0${id}` : undefined),
              load: (s: string) =>
                s === `\0${id}`
                  ? `export default ${JSON.stringify(buildIndex(repoRoot))};`
                  : undefined,
              // `astro dev` never reaches astro:build:done: serve the shots from docs/shots.
              configureServer: (server) => {
                server.middlewares.use((req, res, next) => {
                  const name = /^\/docs\/shots\/([a-z0-9.-]+\.webp)$/.exec(
                    req.url ?? "",
                  )?.[1];
                  const file =
                    name === undefined
                      ? undefined
                      : `${repoRoot}docs/shots/${name}`;
                  if (file === undefined || !existsSync(file)) return next();
                  res.setHeader("content-type", "image/webp");
                  res.end(readFileSync(file));
                });
              },
            },
          ],
        },
      });
    },
    "astro:build:done": ({ dir }) => {
      const shots = `${repoRoot}docs/shots`;
      if (existsSync(shots))
        cpSync(shots, fileURLToPath(new URL("docs/shots", dir)), {
          recursive: true,
          filter: (f) => !f.endsWith(".json"),
        });
    },
  },
});

export default defineConfig({
  output: "server",
  // Prerender in Node: /docs pages are built from files, and workerd's prerender server can't
  // start in agents' sandboxes. lib/api.ts loads cloudflare:workers only when it calls the API.
  adapter: cloudflare({
    imageService: "passthrough",
    prerenderEnvironment: "node",
  }),
  integrations: [react(), docs()],
  // ELK (elkjs, 1.5 MB) in a chunk of its own, loaded only by mermaid's ELK layout (which
  // components/Mermaid.astro doesn't choose). Left to itself, the bundler put code a flowchart
  // shares into the chunk that carries ELK.
  vite: {
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "elkjs",
                test: /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?elkjs[\\/]/,
              },
            ],
          },
        },
      },
    },
  },
  // Code in the docs looks as code does in the file view: githost's own styling, no theme.
  markdown: { syntaxHighlight: false },
  // Prerendered pages as files (docs/api/auth.html), so /docs/api/auth is served without a redirect.
  build: { format: "file" },
  session: false,
  security: { checkOrigin: true },
});
