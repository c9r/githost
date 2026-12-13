// The source hash a binary is built from, for its build.rs (crates/engine and crates/runner
// `include!` this): `src-<24 hex>`, a SHA-256 over every file of `inputs` (paths from the
// repository root; directories walked, skipping `target` directories, `.DS_Store` and symlinks),
// in path order, each as `<path>\0<length>\0<bytes>`. scripts/build.ts `sourceHash` computes the
// same from a checkout, and scripts/serve.ts refuses a binary whose `--source-hash` differs: a
// binary built from other sources (a stale target, another branch) would otherwise serve, and
// tests would pass or fail for the wrong code. Works without git (Docker builds); a dirty tree
// simply hashes differently. Change both sides together.

fn source_hash(inputs: &[&str]) {
    use sha2::{Digest, Sha256};
    use std::path::Path;
    fn walk(root: &Path, rel: &str, out: &mut Vec<String>) {
        let p = root.join(rel);
        let Ok(m) = std::fs::symlink_metadata(&p) else { return };
        if m.file_type().is_symlink() {
            return;
        }
        if m.is_dir() {
            let Ok(rd) = std::fs::read_dir(&p) else { return };
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name == "target" || name == ".DS_Store" {
                    continue;
                }
                walk(root, &format!("{rel}/{name}"), out);
            }
        } else if m.is_file() {
            out.push(rel.to_string());
        }
    }
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let root = Path::new(&manifest).join("../..");
    let mut files = Vec::new();
    for i in inputs {
        walk(&root, i, &mut files);
        // Only for inputs that exist: cargo treats a missing rerun-if-changed path as changed on
        // every build, so a missing one (`.cargo`, in most checkouts) made the build script, and
        // with it the binary, rebuild on every `cargo build`, after the install's prebuild too.
        // Watching the root instead would be no better: cargo scans a directory recursively, and
        // the root holds target/ and node_modules/. An input that appears later does change the
        // hash, but cargo won't rerun for it, so serve's source-hash check refuses the binary
        // until another input changes (or `cargo clean -p` the crate).
        if std::fs::symlink_metadata(root.join(i)).is_ok() {
            println!("cargo:rerun-if-changed={}", root.join(i).display());
        }
    }
    files.sort();
    let mut h = Sha256::new();
    for f in &files {
        let bytes = std::fs::read(root.join(f)).unwrap_or_default();
        h.update(f.as_bytes());
        h.update(b"\0");
        h.update(bytes.len().to_string().as_bytes());
        h.update(b"\0");
        h.update(&bytes);
    }
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    println!("cargo:rustc-env=GITHOST_SOURCE_HASH=src-{}", &hex[..24]);
}
