//! Disk: how much is free, how much each agent's folder holds, and removing a folder whose work is
//! kept (handover §9: 23 idle agents held 62 GB until the lead retired them).

use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// Bytes free to this user on the filesystem holding `path`.
pub fn free(path: &Path) -> u64 {
    let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap_or_default();
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return u64::MAX;
    }
    (s.f_bavail as u64).saturating_mul(s.f_frsize as u64)
}

/// Bytes the filesystem holding `path` has in all, or 0 when it can't be read.
pub fn total(path: &Path) -> u64 {
    let c = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap_or_default();
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return 0;
    }
    (s.f_blocks as u64).saturating_mul(s.f_frsize as u64)
}

/// Bytes a folder holds on disk (allocated blocks, symlinks not followed, each inode once).
pub fn size(path: &Path) -> u64 {
    let mut seen = std::collections::HashSet::new();
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(p) = stack.pop() {
        let Ok(md) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if seen.insert((md.dev(), md.ino())) {
            total += md.blocks() * 512;
        }
        if md.is_dir()
            && let Ok(rd) = std::fs::read_dir(&p)
        {
            stack.extend(rd.flatten().map(|e| e.path()));
        }
    }
    total
}

/// Remove a folder, making sure it's inside `root` first. Returns the bytes it held.
pub fn remove(root: &Path, folder: &Path) -> Result<u64, String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let f = folder.canonicalize().map_err(|e| e.to_string())?;
    if !f.starts_with(&root) || f == root {
        return Err(format!(
            "{} isn't an agent's folder under {}",
            f.display(),
            root.display()
        ));
    }
    let bytes = size(&f);
    // A sandboxed agent can leave read-only directories behind; make them writable to remove them.
    let mut stack = vec![f.clone()];
    while let Some(p) = stack.pop() {
        if let Ok(md) = std::fs::symlink_metadata(&p)
            && md.is_dir()
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(md.mode() | 0o700));
            if let Ok(rd) = std::fs::read_dir(&p) {
                stack.extend(rd.flatten().map(|e| e.path()));
            }
        }
    }
    std::fs::remove_dir_all(&f).map_err(|e| format!("removing {}: {e}", f.display()))?;
    // A scoped agent's folder is `<root>/<owner>/<name>`: the owner's folder goes with its last
    // agent. `remove_dir` removes only an empty folder, so the climb stops at the first one in use.
    let mut up = f.parent();
    while let Some(p) = up {
        if p == root || !p.starts_with(&root) || std::fs::remove_dir(p).is_err() {
            break;
        }
        up = p.parent();
    }
    Ok(bytes)
}

pub fn gib(b: u64) -> String {
    format!("{:.1} GiB", b as f64 / (1u64 << 30) as f64)
}

/// A size in the unit that reads best: `512 B`, `3.4 KiB`, `120.0 MiB`, `1.3 GiB`.
pub fn human(b: u64) -> String {
    match b {
        0..1024 => format!("{b} B"),
        1024..0x10_0000 => format!("{:.1} KiB", b as f64 / 1024.0),
        0x10_0000..0x4000_0000 => format!("{:.1} MiB", b as f64 / f64::from(0x10_0000)),
        _ => gib(b),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn removing_an_owners_last_agent_removes_the_owners_folder_and_no_more() {
        let root = std::env::temp_dir().join(format!("githostd-disk-{}", std::process::id()));
        let a = root.join("owner1/scribe");
        let b = root.join("owner2/one");
        let c = root.join("owner2/two");
        for d in [&a, &b, &c] {
            std::fs::create_dir_all(d.join("work")).unwrap();
        }
        super::remove(&root, &a).unwrap();
        assert!(
            !root.join("owner1").exists(),
            "the owner's empty folder goes too"
        );
        super::remove(&root, &b).unwrap();
        assert!(c.exists(), "an owner with another agent keeps its folder");
        assert!(root.exists(), "never the root");
        assert!(super::remove(&root, &root).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
