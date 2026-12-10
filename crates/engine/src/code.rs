//! The code stream's reads: `POST /engine/code/<action>`, JSON body `{repo, packs, ...}`.
//!
//! The gateway resolves refs to commit ids and sends the repository's pack list; this module
//! only reads objects (archives also write to R2, through the gateway's /internal/packs routes,
//! never into a response). Actions and their bodies are documented in ARCHITECTURE.md
//! ("Engine: code reads"). Everything whose cost grows with history is capped per request and
//! returns a continuation, so the gateway's one engine call per request stays bounded in time.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Value, json};

use super::api::{self, Out};
use super::{Cfg, Res, ensure_packs};

/// Most commits one history request walks before returning a continuation.
const MAX_SCAN: usize = 20_000;
/// Most files a compare or commit returns (GitHub: 300).
const MAX_FILES: usize = 300;
/// Most commits a compare page lists (GitHub: 250).
const MAX_COMPARE_COMMITS: usize = 250;
/// Most commits a compare counts in each direction; past it, counts are lower bounds.
const MAX_COUNT: usize = 100_000;
/// Files larger than this come back without inline content (GitHub's contents API: 1 MB).
const INLINE: u64 = 1 << 20;
/// Largest blob `object` returns base64-encoded (bounded bodies: < 100 MiB once encoded).
const MAX_BLOB: u64 = 64 << 20;
/// Most entries a tree listing returns before it says `truncated` (GitHub: 100,000).
const MAX_TREE: usize = 100_000;
/// How long a cached archive's marker is trusted. Must stay under the R2 lifecycle rule that
/// expires `tmp/` (docs/DEPLOY.md: 1 day); the gateway rebuilds (`force`) if the object is gone.
const ARCHIVE_TTL: std::time::Duration = std::time::Duration::from_secs(12 * 3600);

/// Repository names: `name`, or `owner/name` once namespaces land.
pub fn valid_repo(name: &str) -> bool {
    let mut parts = name.split('/');
    let (a, b, rest) = (parts.next(), parts.next(), parts.next());
    rest.is_none() && a.is_some_and(super::valid_repo) && b.is_none_or(super::valid_repo)
}

pub fn handle(cfg: &Cfg, action: &str, body: &[u8]) -> Out {
    match (|| -> Res<Out> {
        let o: Value = serde_json::from_slice(body)?;
        let repo = o.get("repo").and_then(Value::as_str).unwrap_or("");
        if !valid_repo(repo) {
            return Ok(Out::Json(400, json!({"error": "invalid repo"})));
        }
        let packs: Vec<String> = match o.get("packs") {
            None | Some(Value::Null) => vec![],
            Some(v) => serde_json::from_value(v.clone())?,
        };
        ensure_packs(cfg, repo, &packs)?;
        let g = api::open(cfg, repo)?;
        let o = &o;
        Ok(match action {
            "tree" => api::tree(&g, o)?,
            "blob" => api::blob(&g, o)?,
            "diff" => api::diff(&g, o)?,
            "commits" => Out::Json(200, api::commits(&g, o)?),
            "log" => match o.get("path").and_then(Value::as_str) {
                Some(_) => Out::Json(200, history(&g, o)?),
                None if o.get("cursor").is_some() => Out::Json(200, history(&g, o)?),
                None => Out::Json(200, api::log(&g, o)?),
            },
            "history" => Out::Json(200, history(&g, o)?),
            "commit" => commit(&g, o)?,
            "contents" => contents(&g, o)?,
            "object" => object(&g, o)?,
            "blame" => blame(cfg, repo, &g, o)?,
            "compare" => Out::Json(200, compare(&g, o)?),
            "archive" => archive(cfg, repo, &g, o)?,
            // code-lead's syntax highlighting (highlight.rs; cached by blob).
            "highlight" => api::highlight(cfg, &g, o)?,
            _ => Out::Json(404, json!({"error": "unknown action"})),
        })
    })() {
        Ok(o) => o,
        Err(e) => Out::Json(500, json!({"error": e.to_string()})),
    }
}

fn u64_of(o: &Value, key: &str) -> Option<u64> {
    o.get(key).and_then(Value::as_u64)
}

fn commit_time(c: &gix::Commit<'_>) -> i64 {
    c.time().map(|t| t.seconds).unwrap_or(0)
}

type EntryId = Option<(ObjectId, u16)>;

/// The entry at `path` in a commit's tree: (object, mode), or None if absent.
fn entry_at(commit: &gix::Commit<'_>, path: &str) -> Res<EntryId> {
    let tree = commit.tree()?;
    Ok(tree.lookup_entry_by_path(path)?.map(|e| (e.object_id(), e.mode().value())))
}

/// History, optionally limited to a path, newest first by commit time.
///
/// `{start: [oid], path?, limit?, skip?, cursor?, maxScan?}` → `{commits, next, scanned}`.
/// With a path, a commit is listed if the path's entry differs from every parent's; when it
/// matches some parent's (TREESAME), only that parent is followed (git's default history
/// simplification). At most `maxScan` commits are walked per request; `next` is an opaque
/// cursor (the walk's frontier) to pass back as `cursor`, or null at the end of history.
fn history(g: &gix::Repository, o: &Value) -> Res<Value> {
    let path = api::clean_path(o);
    let limit = u64_of(o, "limit").unwrap_or(30).clamp(1, 1000) as usize;
    let mut skip = u64_of(o, "skip").unwrap_or(0) as usize;
    let max_scan = u64_of(o, "maxScan").unwrap_or(MAX_SCAN as u64).clamp(1, MAX_SCAN as u64) as usize;
    let start = match o.get("cursor").and_then(Value::as_str) {
        Some(c) if !c.is_empty() => c
            .split(',')
            .map(|x| ObjectId::from_hex(x.as_bytes()).map_err(Into::into))
            .collect::<Res<Vec<_>>>()?,
        Some(_) => return Ok(json!({"commits": [], "next": null, "scanned": 0})),
        None => api::oids(o, "start")?,
    };
    // Newest first; equal times leave in the order they were queued (git's commit_list_insert_by_date).
    let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
    let mut seq = 0u64;
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut entries: HashMap<ObjectId, EntryId> = HashMap::new();
    for id in start {
        if seen.insert(id) {
            let c = g.find_commit(id)?;
            queue.push((commit_time(&c), Reverse(seq), id));
            seq += 1;
        }
    }
    let mut out = Vec::new();
    let mut scanned = 0;
    while out.len() < limit && scanned < max_scan {
        let Some((_, _, id)) = queue.pop() else { break };
        scanned += 1;
        let c = g.find_commit(id)?;
        let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
        let mut follow = parents.clone();
        let include = if path.is_empty() {
            true
        } else {
            let mine = match entries.remove(&id) {
                Some(e) => e,
                None => entry_at(&c, &path)?,
            };
            if parents.is_empty() {
                mine.is_some()
            } else {
                let mut same = None;
                for p in &parents {
                    let e = match entries.get(p) {
                        Some(e) => *e,
                        None => {
                            let e = entry_at(&g.find_commit(*p)?, &path)?;
                            entries.insert(*p, e);
                            e
                        }
                    };
                    if e == mine {
                        same = Some(*p);
                        break;
                    }
                }
                match same {
                    Some(p) => {
                        follow = vec![p];
                        false
                    }
                    None => true,
                }
            }
        };
        for p in follow {
            if seen.insert(p) {
                let pc = g.find_commit(p)?;
                queue.push((commit_time(&pc), Reverse(seq), p));
                seq += 1;
            }
        }
        if include {
            if skip > 0 {
                skip -= 1;
            } else {
                out.push(api::commit_json(&c)?);
            }
        }
    }
    let next = if queue.is_empty() {
        Value::Null
    } else {
        let mut f: Vec<_> = queue.into_iter().collect();
        f.sort_by(|a, b| b.cmp(a));
        Value::String(f.iter().map(|(_, _, id)| id.to_string()).collect::<Vec<_>>().join(","))
    };
    Ok(json!({"commits": out, "next": next, "scanned": scanned, "skipped": skip}))
}

/// The changed files between two trees, sorted by path, at most MAX_FILES with patches.
/// `{files, truncated, totalFiles}`.
pub(crate) fn changed_files(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId) -> Res<Value> {
    use gix::object::tree::diff::ChangeDetached as C;
    let old_tree = match old {
        Some(id) => Some(g.find_tree(id)?),
        None => None,
    };
    let new_tree = g.find_tree(new)?;
    let mut changes: Vec<C> = g
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), None)?
        .into_iter()
        .filter(|c| !c.entry_mode().is_tree())
        .collect();
    changes.sort_by(|a, b| a.location().cmp(b.location()));
    let total = changes.len();
    changes.truncate(MAX_FILES);
    let mut files = Vec::with_capacity(changes.len());
    for c in changes {
        let (mut v, sha) = match c {
            C::Addition { location, entry_mode, id, .. } => {
                (api::file_diff(location.to_string(), None, "added", &[], &api::blob_data(g, &id, entry_mode)), id)
            }
            C::Deletion { location, entry_mode, id, .. } => {
                (api::file_diff(location.to_string(), None, "deleted", &api::blob_data(g, &id, entry_mode), &[]), id)
            }
            C::Modification { location, previous_entry_mode, previous_id, entry_mode, id, .. } => (
                api::file_diff(
                    location.to_string(),
                    None,
                    "modified",
                    &api::blob_data(g, &previous_id, previous_entry_mode),
                    &api::blob_data(g, &id, entry_mode),
                ),
                id,
            ),
            C::Rewrite { source_location, source_entry_mode, source_id, entry_mode, id, location, copy, .. } => (
                api::file_diff(
                    location.to_string(),
                    Some(source_location.to_string()),
                    if copy { "copied" } else { "renamed" },
                    &api::blob_data(g, &source_id, source_entry_mode),
                    &api::blob_data(g, &id, entry_mode),
                ),
                id,
            ),
        };
        let changes = v["additions"].as_u64().unwrap_or(0) + v["deletions"].as_u64().unwrap_or(0);
        v["sha"] = json!(sha.to_string());
        v["changes"] = json!(changes);
        files.push(v);
    }
    Ok(json!({"files": files, "truncated": total > MAX_FILES, "totalFiles": total}))
}

/// `{oid}` → the commit (as `commits`) with `files` against its first parent (or the empty
/// tree), capped like compare, and `stats`.
fn commit(g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let Ok(c) = g.find_commit(id) else { return Ok(api::not_found("commit")) };
    let parent = match c.parent_ids().next() {
        Some(p) => Some(g.find_commit(p.detach())?.tree_id()?.detach()),
        None => None,
    };
    let mut v = api::commit_json(&c)?;
    let f = changed_files(g, parent, c.tree_id()?.detach())?;
    let (add, del) = sums(&f["files"]);
    v["stats"] = json!({"additions": add, "deletions": del, "total": add + del});
    v["files"] = f["files"].clone();
    v["filesTruncated"] = f["truncated"].clone();
    v["totalFiles"] = f["totalFiles"].clone();
    Ok(Out::Json(200, v))
}

fn sums(files: &Value) -> (u64, u64) {
    files.as_array().map_or((0, 0), |a| {
        a.iter().fold((0, 0), |(x, y), f| {
            (x + f["additions"].as_u64().unwrap_or(0), y + f["deletions"].as_u64().unwrap_or(0))
        })
    })
}

/// `{base, head, page?, perPage?, files?}` → `{base, head, mergeBase, status, aheadBy, behindBy,
/// totalCommits, commits (oldest first, one page), files, filesTruncated, totalFiles}`.
/// `files` (default true) is computed on page 1 only, as GitHub does.
fn compare(g: &gix::Repository, o: &Value) -> Res<Value> {
    let base = api::oid(o, "base")?;
    let head = api::oid(o, "head")?;
    let per_page = u64_of(o, "perPage").unwrap_or(MAX_COMPARE_COMMITS as u64).clamp(1, MAX_COMPARE_COMMITS as u64) as usize;
    let page = u64_of(o, "page").unwrap_or(1).max(1) as usize;
    let want_files = o.get("files").and_then(Value::as_bool).unwrap_or(true) && page == 1;
    g.find_commit(base)?;
    let hc = g.find_commit(head)?;
    let mb = g.merge_base(base, head).ok().flatten().map(|i| i.detach());
    let walk = |from: ObjectId, hide: ObjectId| -> Res<(Vec<(i64, ObjectId)>, bool)> {
        let mut v = Vec::new();
        for info in g.rev_walk([from]).with_hidden([hide]).all()? {
            let info = info?;
            if v.len() >= MAX_COUNT {
                return Ok((v, true));
            }
            v.push((info.commit_time.unwrap_or(0), info.id));
        }
        Ok((v, false))
    };
    let (mut ahead, ahead_capped) = if base == head { (vec![], false) } else { walk(head, base)? };
    let (behind, behind_capped) = if base == head { (vec![], false) } else { walk(base, head)? };
    let status = match (ahead.len(), behind.len()) {
        (0, 0) => "identical",
        (_, 0) => "ahead",
        (0, _) => "behind",
        _ => "diverged",
    };
    // Oldest first, as GitHub lists them; topological order is kept for equal times by the
    // walk's order (children come first, so reverse it).
    ahead.reverse();
    ahead.sort_by_key(|(t, _)| *t);
    let mut commits = Vec::new();
    for (_, id) in ahead.iter().skip((page - 1) * per_page).take(per_page) {
        commits.push(api::commit_json(&g.find_commit(*id)?)?);
    }
    let mut v = json!({
        "base": base.to_string(), "head": head.to_string(), "mergeBase": mb.map(|m| m.to_string()),
        "status": status, "aheadBy": ahead.len(), "behindBy": behind.len(),
        "countsCapped": ahead_capped || behind_capped,
        "totalCommits": ahead.len(), "page": page, "perPage": per_page, "commits": commits,
        "files": null, "filesTruncated": false, "totalFiles": null,
    });
    if want_files {
        let from = match mb {
            Some(m) => Some(g.find_commit(m)?.tree_id()?.detach()),
            None => None,
        };
        let f = changed_files(g, from, hc.tree_id()?.detach())?;
        v["files"] = f["files"].clone();
        v["filesTruncated"] = f["truncated"].clone();
        v["totalFiles"] = f["totalFiles"].clone();
    }
    Ok(v)
}

fn entry_json(g: &gix::Repository, name: &str, path: &str, mode: gix::objs::tree::EntryMode, id: &gix::oid) -> Value {
    let size = if mode.is_blob() || mode.is_link() { g.find_header(id).ok().map(|h| h.size()) } else { None };
    json!({"name": name, "path": path, "type": api::kind_str(mode), "mode": api::mode_str(mode),
        "oid": id.to_string(), "size": size})
}

/// `{commit, path}` → one of
/// `{type: "dir", path, oid, entries}`, `{type: "file"|"symlink", path, oid, mode, size,
/// content (base64, absent past 1 MiB), target (symlinks)}`, `{type: "submodule", path, oid}`.
fn contents(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let root = g.find_commit(commit)?.tree()?;
    let (id, mode) = if path.is_empty() {
        (root.id, gix::objs::tree::EntryKind::Tree.into())
    } else {
        match root.lookup_entry_by_path(&path)? {
            Some(e) => (e.object_id(), e.mode()),
            None => return Ok(api::not_found("path")),
        }
    };
    let name = path.rsplit('/').next().unwrap_or("").to_owned();
    if mode.is_tree() {
        let t = g.find_tree(id)?;
        let mut entries = Vec::new();
        for e in t.decode()?.entries.iter() {
            let n = e.filename.to_str_lossy().into_owned();
            let p = if path.is_empty() { n.clone() } else { format!("{path}/{n}") };
            entries.push(entry_json(g, &n, &p, e.mode, e.oid));
            if entries.len() >= MAX_TREE {
                break;
            }
        }
        return Ok(Out::Json(200, json!({"type": "dir", "name": name, "path": path, "oid": id.to_string(), "entries": entries})));
    }
    if mode.is_commit() {
        return Ok(Out::Json(200, json!({"type": "submodule", "name": name, "path": path, "oid": id.to_string()})));
    }
    let size = g.find_header(id)?.size();
    let mut v = json!({"type": if mode.is_link() { "symlink" } else { "file" }, "name": name, "path": path,
        "oid": id.to_string(), "mode": api::mode_str(mode), "size": size});
    if size <= INLINE || mode.is_link() {
        let b = g.find_blob(id)?;
        if mode.is_link() {
            v["target"] = json!(b.data.to_str_lossy());
        }
        v["content"] = json!(base64(&b.data));
    }
    Ok(Out::Json(200, v))
}

/// Objects by id, for GitHub's git database API.
/// `{oid, kind: "tree", recursive?}` → `{sha, tree: [{path, mode, type, sha, size}], truncated}`
/// (a commit or tag id peels to its tree);
/// `{oid, kind: "blob"}` → `{sha, size, content (base64)}`.
fn object(g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
    let Ok(obj) = g.find_object(id) else { return Ok(api::not_found("object")) };
    match kind {
        "blob" => {
            if obj.kind != gix::object::Kind::Blob {
                return Ok(api::not_found("blob"));
            }
            if obj.data.len() as u64 > MAX_BLOB {
                return Ok(Out::Json(413, json!({"error": "blob too large for the JSON API; fetch it raw"})));
            }
            Ok(Out::Json(200, json!({"sha": id.to_string(), "size": obj.data.len(), "content": base64(&obj.data)})))
        }
        "tree" => {
            let Ok(tree) = obj.peel_to_tree() else { return Ok(api::not_found("tree")) };
            let recursive = o.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            let mut out = Vec::new();
            let mut truncated = false;
            let mut stack = vec![(String::new(), tree.id)];
            'walk: while let Some((dir, tid)) = stack.pop() {
                let t = g.find_tree(tid)?;
                for e in t.decode()?.entries.iter() {
                    let n = e.filename.to_str_lossy();
                    let p = if dir.is_empty() { n.into_owned() } else { format!("{dir}/{n}") };
                    if recursive && e.mode.is_tree() {
                        stack.push((p.clone(), e.oid.to_owned()));
                    }
                    let mut v = entry_json(g, "", &p, e.mode, e.oid);
                    v.as_object_mut().map(|m| m.remove("name"));
                    out.push(v);
                    if out.len() >= MAX_TREE {
                        truncated = true;
                        break 'walk;
                    }
                }
            }
            if recursive {
                out.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
            }
            Ok(Out::Json(200, json!({"sha": tree.id.to_string(), "tree": out, "truncated": truncated})))
        }
        _ => Ok(Out::Json(400, json!({"error": "kind must be tree or blob"}))),
    }
}

/// FNV-1a, for cache file names (the file records what it's for, and is checked on read).
fn fnv(s: &[u8]) -> u64 {
    s.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3))
}

fn cache_dir(cfg: &Cfg, repo: &str, what: &str) -> PathBuf {
    cfg.data.join(repo).join("cache").join(what)
}

/// Write `data` to `path` atomically (temp file and rename).
fn write_atomic(path: &std::path::Path, data: &[u8]) -> Res<()> {
    std::fs::create_dir_all(path.parent().ok_or("bad path")?)?;
    let tmp = path.with_extension(format!("tmp-{}", super::unique_id()));
    std::fs::File::create(&tmp)?.write_all(data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// `{commit, path, ranges?: [[start, end]] (1-based, inclusive)}` →
/// `{commit, path, lines, ranges: [{start, lines, commit, origStart, origPath}], commits: {oid: commit}}`.
/// Every line of the file at `commit` is in exactly one range (or of the requested ranges).
/// Cached on disk by (commit, path, ranges): a commit's blame never changes.
fn blame(cfg: &Cfg, repo: &str, g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let ranges: Vec<(u32, u32)> = match o.get("ranges") {
        None | Some(Value::Null) => vec![],
        Some(v) => serde_json::from_value::<Vec<(u32, u32)>>(v.clone()).map_err(|_| "ranges must be [[start, end], ...]")?,
    };
    if ranges.iter().any(|&(a, b)| a == 0 || b < a) {
        return Ok(Out::Json(400, json!({"error": "ranges are 1-based and inclusive: [[start, end], ...]"})));
    }
    let what = format!("{path}\0{ranges:?}");
    let file = cache_dir(cfg, repo, "blame").join(commit.to_string()).join(format!("{:016x}.json", fnv(what.as_bytes())));
    if let Ok(data) = std::fs::read(&file)
        && let Ok(v) = serde_json::from_slice::<Value>(&data)
        && v["path"].as_str() == Some(path.as_str())
        && v["key"].as_str() == Some(what.as_str())
    {
        let mut v = v;
        v.as_object_mut().map(|m| m.remove("key"));
        v["cached"] = json!(true);
        return Ok(Out::Json(200, v));
    }
    let root = g.find_commit(commit)?.tree()?;
    match root.lookup_entry_by_path(&path)? {
        Some(e) if e.mode().is_blob() => {}
        _ => return Ok(api::not_found("file")),
    }
    let mut opts = gix::repository::blame_file::Options { rewrites: Some(Default::default()), ..Default::default() };
    if !ranges.is_empty() {
        opts.ranges = gix::blame::BlameRanges::from_one_based_inclusive_ranges(ranges.iter().map(|&(a, b)| a..=b).collect())?;
    }
    let t = std::time::Instant::now();
    let out = g.blame_file(path.as_bytes().as_bstr(), commit, opts)?;
    let lines = if out.blob.is_empty() { 0 } else { out.blob.lines_with_terminator().count() };
    let mut commits = serde_json::Map::new();
    let mut hunks = Vec::with_capacity(out.entries.len());
    for e in &out.entries {
        let id = e.commit_id.to_string();
        if !commits.contains_key(&id) {
            commits.insert(id.clone(), api::commit_json(&g.find_commit(e.commit_id)?)?);
        }
        hunks.push(json!({
            "start": e.start_in_blamed_file + 1, "lines": e.len.get(), "commit": id,
            "origStart": e.start_in_source_file + 1,
            "origPath": e.source_file_name.as_ref().map_or(path.clone(), |p| p.to_str_lossy().into_owned()),
        }));
    }
    let s = &out.statistics;
    let mut v = json!({"commit": commit.to_string(), "path": path, "lines": lines, "ranges": hunks,
        "commits": commits, "stats": {"commitsTraversed": s.commits_traversed, "blobsDiffed": s.blobs_diffed,
        "ms": t.elapsed().as_millis() as u64}, "key": what});
    write_atomic(&file, &serde_json::to_vec(&v)?).ok();
    v.as_object_mut().map(|m| m.remove("key"));
    v["cached"] = json!(false);
    Ok(Out::Json(200, v))
}

/// `{commit, format: "tar.gz"|"zip", prefix, force?}` → `{key, bytes, cached}`.
/// The archive is written to R2 under `<repo>/archive-<tree>-<prefix hash>.<ext>` (the gateway
/// keeps it under `tmp/`, which expires), and remembered on disk: the same tree and prefix
/// reuse it until ARCHIVE_TTL. `force` rebuilds (the gateway found the object gone).
fn archive(cfg: &Cfg, repo: &str, g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let (format, ext) = match o.get("format").and_then(Value::as_str) {
        Some("tar.gz") => (gix_archive::Format::TarGz { compression_level: None }, "tar.gz"),
        Some("zip") => (gix_archive::Format::Zip { compression_level: None }, "zip"),
        _ => return Ok(Out::Json(400, json!({"error": "format must be tar.gz or zip"}))),
    };
    let prefix = o.get("prefix").and_then(Value::as_str).unwrap_or("");
    if prefix.split('/').any(|p| p == ".." || p == ".") || prefix.starts_with('/') || prefix.len() > 300 {
        return Ok(Out::Json(400, json!({"error": "bad prefix"})));
    }
    let prefix = if prefix.is_empty() || prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
    let force = o.get("force").and_then(Value::as_bool).unwrap_or(false);
    let c = g.find_commit(commit)?;
    let tree = c.tree_id()?.detach();
    let name = format!("archive-{tree}-{:016x}.{ext}", fnv(prefix.as_bytes()));
    let key = format!("{repo}/{name}");
    let marker = cache_dir(cfg, repo, "archives").join(&name);
    if !force
        && let Ok(m) = std::fs::metadata(&marker)
        && m.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < ARCHIVE_TTL)
        && let Ok(bytes) = std::fs::read_to_string(&marker).map(|s| s.trim().parse::<u64>())
        && let Ok(bytes) = bytes
    {
        return Ok(Out::Json(200, json!({"key": key, "bytes": bytes, "cached": true})));
    }
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let path = tmp.join(format!("{}-{}", key.replace('/', "_"), super::unique_id()));
    let _cleanup = super::RemoveOnDrop(path.clone());
    {
        let (stream, _index) = g.worktree_stream(tree)?;
        let file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&path)?);
        let opts = gix_archive::Options {
            format,
            tree_prefix: if prefix.is_empty() { None } else { Some(prefix.clone().into()) },
            modification_time: commit_time(&c),
        };
        let stop = std::sync::atomic::AtomicBool::new(false);
        g.worktree_archive(stream, file, gix::progress::Discard, &stop, opts)?;
    }
    let bytes = std::fs::metadata(&path)?.len();
    super::upload(cfg, &key, &path)?;
    write_atomic(&marker, bytes.to_string().as_bytes())?;
    Ok(Out::Json(200, json!({"key": key, "bytes": bytes, "cached": false})))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for ch in data.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if ch.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if ch.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648() {
        for (i, o) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(i.as_bytes()), o);
        }
    }

    #[test]
    fn repo_names() {
        assert!(valid_repo("a"));
        assert!(valid_repo("acceptance/a-b.c"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("../x"));
        assert!(!valid_repo(""));
        assert!(!valid_repo("a/"));
    }
}
