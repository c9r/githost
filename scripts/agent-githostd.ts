// A Linux githostd built from this checkout, for local agent containers (scripts/agent-container-host.ts
// mounts it over the image's with GITHOST_AGENT_GITHOSTD), so a walk runs the code being walked.
//
//   node scripts/agent-githostd.ts [--out <dir>]     prints the binary's path
//
// Built inside githost-agent:box (GITHOST_AGENT_BUILD_IMAGE), which has the toolchain, with the checkout
// mounted read-only. Docker volumes hold its target and cargo registry (gd-target and gd-cargo), so every
// worker's builds share one cache instead of each keeping a target/. A debug build: a walk doesn't need
// release's speed, and it builds in a fraction of the time.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = values.out ?? join(tmpdir(), "agent-githostd");
mkdirSync(out, { recursive: true });
const checkout = join(import.meta.dirname, "..");
const image = process.env.GITHOST_AGENT_BUILD_IMAGE ?? "githost-agent:box";

execFileSync(
  "docker",
  [
    "run",
    "--rm",
    "--user",
    "root",
    "--entrypoint",
    "sh",
    "-v",
    `${checkout}:/src:ro`,
    "-v",
    "gd-target:/target",
    "-v",
    "gd-cargo:/usr/local/cargo/registry",
    "-v",
    `${out}:/out`,
    "-e",
    "CARGO_TARGET_DIR=/target",
    "-w",
    "/src",
    image,
    "-c",
    "cargo build --locked -p githostd && cp /target/debug/githostd /out/githostd && chmod 0755 /out/githostd",
  ],
  { stdio: ["ignore", "inherit", "inherit"] },
);
console.log(join(out, "githostd"));
