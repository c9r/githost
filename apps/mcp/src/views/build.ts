// Build the MCP views: each <name>.ts here, bundled for the browser with its <name>.css into one
// self-contained <name>.html beside it (inline style and script, nothing fetched), which mcp serves
// as a ui:// resource (src/ui/ui.ts). The .html files are build output and gitignored. Moved from
// apps/gateway/src/mcp/views as it was.
//
// `pnpm --filter @githost/mcp build:views` (node src/views/build.ts) builds them; scripts/system.ts
// runs it before mcp's `cf build`, and vitest.config.ts before the tests. Offline: esbuild bundles
// from node_modules.
import { build } from "esbuild";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** The views, by name: decision (show_decision), for-you (show_for_you), project (show_project). */
export const VIEWS = ["decision", "for-you", "project"] as const;

/** Each view's page title. */
const TITLES: Record<(typeof VIEWS)[number], string> = {
  decision: "A decision",
  "for-you": "What needs you",
  project: "A project",
};

/** Bundle one view into its .html; returns the file written. */
export async function buildView(name: (typeof VIEWS)[number]): Promise<string> {
  const out = await build({
    entryPoints: [join(here, `${name}.ts`)],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
  const [js] = out.outputFiles;
  if (js === undefined) throw new Error(`${name}: esbuild wrote nothing`);
  // The decision view's stylesheet is the views' design system; a view adds its own after it.
  const css = [
    readFileSync(join(here, "decision.css"), "utf8"),
    ...(name === "decision"
      ? []
      : [readFileSync(join(here, `${name}.css`), "utf8")]),
  ].join("\n");
  // Inline, a closing tag inside the script or style would end it early.
  const script = js.text.replace(/<\/(script)/gi, "<\\/$1");
  const style = css.replace(/<\/(style)/gi, "<\\/$1");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLES[name]} · githost</title>
<style>${style}</style>
</head>
<body>
<main id="app"></main>
<script>${script}</script>
</body>
</html>
`;
  const file = join(here, `${name}.html`);
  // Written whole, then renamed: suites that build at once never read a page half written.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, html);
  renameSync(tmp, file);
  return file;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const v of VIEWS) {
    const file = await buildView(v);
    process.stderr.write(
      `[views] ${v}: ${(readFileSync(file).length / 1024).toFixed(0)} KiB\n`,
    );
  }
}
