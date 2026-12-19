//! githost's plugin for Claude Code, carried inside githostd. Only the plugin, inside a session,
//! counts what an agent spends and stops it at its budget, so a githostd that someone downloads has
//! it without their having to find it, and always the one it was built with.
//!
//! It's written into githostd's own folder, which no agent can write (walls.rs), in a folder named
//! for what's in it: a session goes on with the plugin it started with when githostd is upgraded.

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

macro_rules! files {
    ($($name:literal),*) => {
        [$(($name, include_bytes!(concat!("../../../plugins/githost/", $name)).as_slice())),*]
    };
}

/// All of `plugins/githost` but its tests.
const FILES: [(&str, &[u8]); 3] = files![
    ".claude-plugin/plugin.json",
    "hooks/hooks.json",
    "hooks/register.ts"
];

/// The plugin's folder, written if it isn't there whole.
pub fn put(home: &Path) -> std::io::Result<PathBuf> {
    let mut sum = Sha256::new();
    for (name, bytes) in FILES {
        sum.update((name.len() as u64).to_le_bytes());
        sum.update(name);
        sum.update((bytes.len() as u64).to_le_bytes());
        sum.update(bytes);
    }
    let id = crate::util::hex(&sum.finalize()[..8]);
    // Claude Code takes an absolute path only, whatever `--home` was given.
    let dir = std::path::absolute(home)?.join("plugin").join(id);
    for (name, bytes) in FILES {
        let file = dir.join(name);
        if std::fs::read(&file).is_ok_and(|b| b == bytes) {
            continue;
        }
        std::fs::create_dir_all(file.parent().unwrap_or(&dir))?;
        crate::util::write_private(&file, bytes)?;
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_carries_the_whole_plugin_and_mends_a_changed_one() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost");
        let mut there = Vec::new();
        let mut dirs = vec![source.clone()];
        while let Some(d) = dirs.pop() {
            for e in std::fs::read_dir(d).unwrap() {
                let p = e.unwrap().path();
                let name = p.strip_prefix(&source).unwrap().display().to_string();
                if name == "test" || name.ends_with(".DS_Store") {
                    continue;
                } else if p.is_dir() {
                    dirs.push(p);
                } else {
                    there.push(name);
                }
            }
        }
        there.sort();
        assert_eq!(there, FILES.map(|(n, _)| n), "a file added to the plugin");

        let home = std::env::temp_dir().join(format!("githostd-plugin-{}", crate::util::uuid()));
        let dir = put(&home).unwrap();
        for (name, bytes) in FILES {
            assert_eq!(std::fs::read(dir.join(name)).unwrap(), bytes);
        }
        std::fs::write(dir.join("hooks/register.ts"), "cut sh").unwrap();
        assert_eq!(put(&home).unwrap(), dir);
        assert_eq!(
            std::fs::read(dir.join("hooks/register.ts")).unwrap(),
            FILES[2].1
        );
        std::fs::remove_dir_all(&home).unwrap();
    }
}
