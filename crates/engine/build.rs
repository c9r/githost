// The binary's source hash (crates/source-hash.rs): `githost-engine --source-hash` prints it.
include!("../source-hash.rs");

fn main() {
    source_hash(&["Cargo.toml", "Cargo.lock", ".cargo", "crates/source-hash.rs", "crates/engine", "crates/wire", "crates/commit"]);
}
