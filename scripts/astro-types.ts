// Astro's generated types (apps/web/.astro, gitignored): what `getCollection` returns for each
// content collection, and the Cloudflare adapter's Workers types (integrations/_astrojs_cloudflare).
// Without them a collection's entries are `any`, which tsc accepts and type-aware lint refuses
// (no-unsafe-*), and code apps/web reaches in the gateway misses its Workers types. `pnpm lint` and
// `pnpm typecheck` run this first: it runs `astro sync` (about 10 s) when the types are missing or
// were generated from other inputs than now, and otherwise does nothing. The inputs are the content
// config, the Astro config, web's cloudflare.config.ts and the lockfile (which pins Astro and the adapter):
// a stamp of their hash, kept beside the types, says which ones they were made from.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "apps", "web");
const types = join(web, ".astro", "content.d.ts");
const stamp = join(web, ".astro", "githost-sync-inputs");
const inputs = [
  join(web, "src", "content.config.ts"),
  join(web, "astro.config.ts"),
  join(web, "cloudflare.config.ts"),
  join(root, "pnpm-lock.yaml"),
];

const hash = createHash("sha256");
for (const f of inputs) {
  hash.update(f.slice(root.length));
  hash.update(existsSync(f) ? readFileSync(f) : "");
}
const key = hash.digest("hex");

const current =
  existsSync(types) && existsSync(stamp) && readFileSync(stamp, "utf8") === key;
if (!current) {
  const r = spawnSync("pnpm", ["exec", "astro", "sync"], {
    cwd: web,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
  });
  if (r.status !== 0) {
    console.error("astro-types: `astro sync` failed in apps/web");
    process.exit(r.status ?? 1);
  }
  writeFileSync(stamp, key);
}
