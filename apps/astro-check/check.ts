// Type-checks apps/web's .astro files (frontmatter and template expressions), which `tsc` can't
// read. `astro check` refuses to start when the project's TypeScript is 7, but its checker,
// @astrojs/check, loads its own TypeScript: this package pins that copy to 6 and calls the
// checker directly. It goes when TypeScript 7.1's content mappers (@astrojs/ts-content-mapper)
// let `tsc` read .astro files itself. `pnpm typecheck` at the root runs `astro sync` first.
import { check } from "@astrojs/check";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const failed = await check({ root: web, minimumFailingSeverity: "warning" });
process.exitCode = failed === false ? 0 : 1;
