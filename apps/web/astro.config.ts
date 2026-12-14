import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import type { AstroIntegration } from "astro";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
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

/** The icons' versions: each icon file in public/ by a hash of its bytes, as the virtual module
 * `virtual:icons`. Pages link `/favicon.svg?v=<hash>`, so a changed mark reaches browsers (Safari
 * above all) that cache a favicon until its URL changes. */
const icons = (): AstroIntegration => {
  const dir = fileURLToPath(new URL("./public/", import.meta.url));
  const isIcon = (f: string) => /^(favicon|icon-|app-icon-|badge-)/.test(f);
  const hash = (b: string | Buffer) =>
    createHash("sha256").update(b).digest("hex").slice(0, 10);
  const versions = () => {
    const v: Record<string, string> = Object.fromEntries(
      readdirSync(dir)
        .filter(isIcon)
        .sort()
        .map((f) => [f, hash(readFileSync(dir + f))]),
    );
    // The manifest lists icons, so its version follows theirs (src/pages/manifest.webmanifest.ts).
    v["manifest.webmanifest"] = hash(JSON.stringify(v));
    return v;
  };
  const id = "virtual:icons";
  return {
    name: "githost-icons",
    hooks: {
      "astro:config:setup": ({ updateConfig }) => {
        updateConfig({
          vite: {
            plugins: [
              {
                name: "githost-icons",
                resolveId: (s: string) => (s === id ? `\0${id}` : undefined),
                load: (s: string) =>
                  s === `\0${id}`
                    ? `export default ${JSON.stringify(versions())};`
                    : undefined,
              },
            ],
          },
        });
      },
    },
  };
};

/** /sw.js, the service worker (src/sw/sw.ts): its types stripped, at the root so its scope is the
 * whole site; in `astro dev`, served the same way from the source. */
const serviceWorker = (): AstroIntegration => {
  const src = fileURLToPath(new URL("./src/sw/sw.ts", import.meta.url));
  const js = () => stripTypeScriptTypes(readFileSync(src, "utf8"));
  return {
    name: "githost-sw",
    hooks: {
      "astro:config:setup": ({ updateConfig }) => {
        updateConfig({
          vite: {
            plugins: [
              {
                name: "githost-sw",
                configureServer: (server) => {
                  server.middlewares.use((req, res, next) => {
                    if (req.url !== "/sw.js") return next();
                    res.setHeader("content-type", "text/javascript");
                    res.setHeader("cache-control", "no-cache");
                    res.end(js());
                  });
                },
              },
            ],
          },
        });
      },
      "astro:build:done": ({ dir }) => {
        writeFileSync(fileURLToPath(new URL("sw.js", dir)), js());
      },
    },
  };
};

export default defineConfig({
  output: "server",
  // Prerender in Node: /docs pages are built from files, and workerd's prerender server can't
  // start in agents' sandboxes. lib/api.ts loads cloudflare:workers only when it calls the API.
  adapter: cloudflare({
    imageService: "passthrough",
    prerenderEnvironment: "node",
  }),
  integrations: [react(), docs(), serviceWorker(), icons()],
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
  security: {
    checkOrigin: true,
    // The site-wide Content-Security-Policy, behind the Markdown sanitizer: were user content ever
    // to carry a script or an outside image past it, the browser still runs and fetches nothing.
    // Astro hashes every script it emits (islands' bootstraps included) into a <meta> policy on
    // each page, prerendered or not; the gateway adds what a <meta> can't say (frame-ancestors)
    // as a header (apps/gateway/src/index.ts). Images are the host's own, and outside ones come
    // through its image proxy (/-/img/), so img-src is 'self'. Styles keep 'unsafe-inline': the
    // renderer's table alignment, components' style attributes and Mermaid's SVG use them, and a
    // style can't run anything.
    csp: {
      directives: [
        "default-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self'",
        "connect-src 'self'",
        "font-src 'self'",
        "worker-src 'self'",
        "manifest-src 'self'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
      ],
      scriptDirective: { resources: ["'self'"] },
      styleDirective: { resources: ["'self'", "'unsafe-inline'"] },
    },
  },
});
