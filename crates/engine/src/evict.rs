//! Room on the engine's disk for a fill: the repositories used least recently leave the cache.
//!
//! Every repository an engine serves keeps its packs, indexes and reach sets under `data/<repo>`,
//! and nothing removed them but a deploy. On a reader that serves any repository (program
//! design/engine-reads.md), or a writer whose repository forked many, the disk filled, and a full
//! disk refuses every fill until the next deploy. So before a fill, while the disk's free space is
//! under its target, the least recently used repository directory goes whole, unless something is
//! using it:
//! - a request holds its packs (`Using`: a fetch streaming, a fill, a receive, a job's run);
//! - a job of it is running (jobs.rs), or a rewrite keeps its state between polls (`rewrites/`);
//! - it is the repository being filled.
//!
//! What goes is only a cache: every pack and index is in R2, and the next request that needs one
//! fills it again. A flight's file (flight.rs) is under `data/flight`, not here.
//!
//! A directory is moved aside under the lock every `Using` takes first (so no request starts on it
//! meanwhile), then deleted with no lock held.
//!
//! Only a fill makes room. A disk that grows from receives or a repack's output, with no fill,
//! relies on flight.rs's disk check, which refuses a build rather than evicting.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::{Cfg, in_use, jobs, unique_id, valid_repo};

/// Free bytes the disk keeps before a fill: `GITHOST_ENGINE_DISK_FREE` (bytes), else a fifth of it.
fn target(total: u64) -> u64 {
    std::env::var("GITHOST_ENGINE_DISK_FREE").ok().and_then(|v| v.parse().ok()).unwrap_or(total / 5)
}

/// The free and total bytes of the filesystem holding `path`.
// The conversions are needed on one platform and not the other, which clippy can't see from either.
#[allow(clippy::useless_conversion)]
fn space(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a NUL-terminated path and `s` a statvfs the call fills.
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return None;
    }
    // The counts are u32 on macOS and u64 on Linux; the block size is u64 on both.
    let block = u64::from(s.f_frsize);
    Some((u64::from(s.f_bavail) * block, u64::from(s.f_blocks) * block))
}

/// The file whose time says when a repository was last used (`Using::new` touches it).
pub(crate) fn used_mark(dir: &Path) -> PathBuf {
    dir.join("used")
}

/// Note that the repository at `dir` is in use now.
pub(crate) fn touch(dir: &Path) {
    let mark = used_mark(dir);
    let file = std::fs::File::options().create(true).append(true).open(&mark).or_else(|_| {
        std::fs::create_dir_all(dir)?;
        std::fs::File::options().create(true).append(true).open(&mark)
    });
    if let Ok(f) = file {
        f.set_modified(SystemTime::now()).ok();
    }
}

/// The repository directories in the cache, each with when it was last used, least recent first.
fn repositories(data: &Path) -> Vec<(SystemTime, String)> {
    let mut out: Vec<(SystemTime, String)> = std::fs::read_dir(data)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let dir = e.path();
            let cached = ["keys", "objects", "indexes", "reach"].iter().any(|d| dir.join(d).is_dir());
            if !valid_repo(&name) || !cached {
                return None;
            }
            let when = std::fs::metadata(used_mark(&dir)).or_else(|_| std::fs::metadata(&dir)).and_then(|m| m.modified()).ok()?;
            Some((when, name))
        })
        .collect();
    out.sort();
    out
}

/// Whether a rewrite keeps state in the repository's directory between its polls.
fn rewriting(dir: &Path) -> bool {
    std::fs::read_dir(dir.join("rewrites")).is_ok_and(|mut d| d.next().is_some())
}

/// Before filling `repo`: while the disk's free space is under its target, the least recently used
/// repository that nothing is using leaves the cache. → the repositories that went.
pub(crate) fn make_room(cfg: &Cfg, repo: &str) -> Vec<String> {
    make_room_to(cfg, repo, None)
}

/// `make_room` to free bytes `want`, else to `target`.
pub(crate) fn make_room_to(cfg: &Cfg, repo: &str, want: Option<u64>) -> Vec<String> {
    let mut gone = Vec::new();
    let Some((free, total)) = space(&cfg.data) else { return gone };
    let want = want.unwrap_or_else(|| target(total));
    if free >= want {
        return gone;
    }
    for (_, name) in repositories(&cfg.data) {
        if space(&cfg.data).is_some_and(|(free, _)| free >= want) {
            break;
        }
        if name == repo || jobs::running(&name) {
            continue;
        }
        let dir = cfg.data.join(&name);
        let aside = cfg.data.join("tmp").join(format!("evicted-{}", unique_id()));
        {
            let mut m = in_use().lock().unwrap_or_else(|e| e.into_inner());
            if m.get(&dir).is_some_and(|u| !u.live.is_empty()) || rewriting(&dir) {
                continue;
            }
            if std::fs::create_dir_all(cfg.data.join("tmp")).and_then(|()| std::fs::rename(&dir, &aside)).is_err() {
                continue;
            }
            // Its retired packs went with it.
            m.remove(&dir);
        }
        std::fs::remove_dir_all(&aside).ok();
        gone.push(name);
    }
    if !gone.is_empty() {
        let left = space(&cfg.data).map_or(0, |(f, _)| f);
        eprintln!("evict: {} left the cache to make room for {repo} ({} MB free, target {} MB): {}", gone.len(), left >> 20, want >> 20, gone.join(", "));
    }
    gone
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Using;

    fn cached(cfg: &Cfg, repo: &str, age_s: u64) {
        let dir = cfg.data.join(repo);
        std::fs::create_dir_all(dir.join("keys")).unwrap();
        std::fs::write(dir.join("keys").join("k"), "x").unwrap();
        touch(&dir);
        let when = SystemTime::now() - std::time::Duration::from_secs(age_s);
        std::fs::File::options().append(true).open(used_mark(&dir)).unwrap().set_modified(when).unwrap();
    }

    /// With the disk under its target, the least recently used repositories go first, and never
    /// one a request is using, one with a rewrite between polls, or the one being filled.
    #[test]
    fn the_least_recently_used_repositories_go_first_and_never_one_in_use() {
        let data = std::env::temp_dir().join(format!("evict-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        for (r, age) in [("oldest", 400), ("held", 300), ("rewriting", 250), ("old", 200), ("filling", 150), ("new", 10)] {
            cached(&cfg, r, age);
        }
        std::fs::create_dir_all(data.join("rewriting/rewrites/k")).unwrap();
        let held = Using::new(&cfg, "held");
        // Using touched it: as old again.
        cached(&cfg, "held", 300);
        let order: Vec<String> = repositories(&data).into_iter().map(|(_, n)| n).collect();
        assert_eq!(order, ["oldest", "held", "rewriting", "old", "filling", "new"]);
        // A target no disk meets: everything that may go goes.
        let gone = make_room_to(&cfg, "filling", Some(u64::MAX));
        assert_eq!(gone, ["oldest", "old", "new"]);
        for r in ["held", "rewriting", "filling"] {
            assert!(data.join(r).join("keys").exists(), "{r} stays");
        }
        drop(held);
        assert!(!data.join("oldest").exists());
        std::fs::remove_dir_all(&data).ok();
    }

    /// A disk over its target loses nothing.
    #[test]
    fn a_disk_with_room_keeps_everything() {
        let data = std::env::temp_dir().join(format!("evict-room-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        cached(&cfg, "a", 100);
        assert!(make_room_to(&cfg, "b", Some(0)).is_empty());
        assert!(data.join("a").exists());
        std::fs::remove_dir_all(&data).ok();
    }
}
