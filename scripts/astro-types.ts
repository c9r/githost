// Astro's generated types (apps/web/.astro, gitignored): what `getCollection` returns for each
// content collection. Without them a collection's entries are `any`, which tsc accepts and
// type-aware lint refuses (no-unsafe-*), so a fresh checkout checked before any build fails lint
// and typechecks the collections against nothing. `pnpm lint` and `pnpm typecheck` run this first:
// it runs `astro sync` (about 10 s) when the types are missing or older than the content config,
// and otherwise does nothing.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web");
const types = join(web, ".astro", "content.d.ts");
const config = join(web, "src", "content.config.ts");

if (!existsSync(types) || statSync(types).mtimeMs < statSync(config).mtimeMs) {
  const r = spawnSync("pnpm", ["exec", "astro", "sync"], {
    cwd: web,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
  });
  if (r.status !== 0) {
    console.error("astro-types: `astro sync` failed in apps/web");
    process.exit(r.status ?? 1);
  }
}
