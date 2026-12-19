// Type-checks apps/web's .astro files (frontmatter and template expressions), which `tsc` can't read.
//
//   node check.ts [<file> ...]      those pages, by path from apps/web; every page when none is named
//
// `astro check` refuses to start when the project's TypeScript is 7, so this calls the checker it runs,
// @astrojs/language-server's, with a TypeScript 6 of this package's own. It goes when TypeScript 7.1's
// content mappers (@astrojs/ts-content-mapper) let `tsc` read .astro files itself. `pnpm typecheck` at
// the root runs `astro sync` first.
import { AstroCheck } from "@astrojs/language-server";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const web = join(import.meta.dirname, "..", "web");
const named = process.argv.slice(2).map((f) => join(web, f));
// The checker takes a file it can't find for an empty page, which would pass.
const missing = named.filter((f) => !existsSync(f));
if (missing.length > 0) {
  console.error(`no such page: ${missing.join(", ")}`);
  process.exit(2);
}
const checker = new AstroCheck(
  web,
  createRequire(import.meta.url).resolve("typescript"),
  undefined,
);
const { fileChecked, errors, warnings } = await checker.lint({
  ...(named.length > 0 ? { fileNames: named } : {}),
  logErrors: { level: "warning" },
});
console.log(
  `${String(fileChecked)} pages: ${String(errors)} errors, ${String(warnings)} warnings`,
);
process.exitCode = errors + warnings > 0 ? 1 : 0;
