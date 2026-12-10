// Build the native engine and CI runner, the wire crate for wasm, stage the wasm for the gateway, and
// build the web UI (apps/web, Astro) into apps/web/dist.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (args) => execFileSync("cargo", args, { cwd: root, stdio: ["ignore", process.stderr, process.stderr] });

export function build() {
  run(["build", "--release", "--locked", "-p", "githost-engine", "-p", "githost-runner"]);
  run(["build", "--release", "--locked", "--target", "wasm32-unknown-unknown", "-p", "githost-wire"]);
  mkdirSync(join(root, "apps/gateway/build"), { recursive: true });
  copyFileSync(
    join(root, "target/wasm32-unknown-unknown/release/githost_wire.wasm"),
    join(root, "apps/gateway/build/wire.wasm"),
  );
  execFileSync(process.execPath, [join(root, "apps/web/node_modules/astro/bin/astro.mjs"), "build", "--silent"], {
    cwd: join(root, "apps/web"),
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", process.stderr, process.stderr],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
