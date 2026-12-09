// Build the native engine and the wire crate for wasm, and stage the wasm for the gateway.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (args) => execFileSync("cargo", args, { cwd: root, stdio: ["ignore", process.stderr, process.stderr] });

export function build() {
  run(["build", "--release", "--locked", "-p", "githost-engine"]);
  run(["build", "--release", "--locked", "--target", "wasm32-unknown-unknown", "-p", "githost-wire"]);
  mkdirSync(join(root, "apps/gateway/build"), { recursive: true });
  copyFileSync(
    join(root, "target/wasm32-unknown-unknown/release/githost_wire.wasm"),
    join(root, "apps/gateway/build/wire.wasm"),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
