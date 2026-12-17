// The source hash a Rust build is keyed by (scripts/bin-cache.ts) and a native binary reports
// (`<bin> --source-hash`, crates/source-hash.rs): its own module, so a test config can key the bin
// cache without loading the whole build (scripts/wasm.ts).
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The source hash a native binary must report (`<bin> --source-hash`): `src-<24 hex>` over the
 * files it is built from, computed exactly as crates/source-hash.rs computes it in the binary's
 * build.rs. Change both together.
 */
export function sourceHash(name: string): string {
  const crate = name.replace(/^githost-/, "");
  const inputs = [
    "Cargo.toml",
    "Cargo.lock",
    ".cargo",
    "crates/source-hash.rs",
    `crates/${crate}`,
    "crates/wire",
    // What a workflow file means, which the runner links (its build.rs).
    ...(crate === "runner" ? ["crates/workflow"] : []),
    // Commits made in Rust, which the engine links (its build.rs).
    ...(crate === "engine" ? ["crates/commit"] : []),
  ];
  const files: string[] = [];
  const walk = (rel: string): void => {
    let st;
    try {
      st = lstatSync(join(root, rel));
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const e of readdirSync(join(root, rel)))
        if (e !== "target" && e !== ".DS_Store") walk(`${rel}/${e}`);
    } else if (st.isFile()) files.push(rel);
  };
  for (const i of inputs) walk(i);
  // Byte order, as Rust sorts Strings (paths here are ASCII; a plain sort would differ beyond it).
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const h = createHash("sha256");
  for (const f of files) {
    const bytes = readFileSync(join(root, f));
    h.update(`${f}\0${bytes.length}\0`);
    h.update(bytes);
  }
  return `src-${h.digest("hex").slice(0, 24)}`;
}
