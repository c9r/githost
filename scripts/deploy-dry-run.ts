// `pnpm deploy:dry-run`: build everything, then `wrangler deploy --dry-run` for both Workers
// with the production configuration. Nothing is uploaded. The Engine container image needs
// Docker to build, so it is skipped here (--containers-rollout=none); its Dockerfile is
// crates/engine/Dockerfile. Bundles are written to $TMPDIR/githost-dry-run.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "./build.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(tmpdir(), "githost-dry-run");
const wrangler = (cwd: string, args: string[]) =>
  execFileSync(
    process.execPath,
    [join(root, "apps/gateway/node_modules/wrangler/bin/wrangler.js"), ...args],
    {
      cwd,
      stdio: "inherit",
    },
  );

await build();
wrangler(join(root, "apps/gateway"), [
  "deploy",
  "--dry-run",
  "--containers-rollout=none",
  "-c",
  "wrangler.production.jsonc",
  "--outdir",
  join(out, "gateway"),
]);
wrangler(join(root, "apps/web"), [
  "deploy",
  "--dry-run",
  "-c",
  "dist/server/wrangler.json",
  "--outdir",
  join(out, "web"),
]);
console.log(`dry run ok; bundles in ${out}`);
