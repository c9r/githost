//! Reads for the product API (history, trees, blobs, diffs) and review merges.
//! The gateway resolves refs and sends commit ids; this module only reads objects, except
//! `merge`, which merges, squashes or rebases a review (see `merge.rs`) and returns the new objects as a pack for the gateway
//! to store like any pushed pack.

use std::path::Path;

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde::Deserialize;
use serde_json::{Value, json};

use super::linediff::{LineDiff, Whitespace};
use super::{Cfg, Res, View, odb_at};

#[derive(Deserialize)]
pub struct Req {
    #[serde(default)]
    packs: Vec<String>,
    #[serde(flatten)]
    op: Value,
}

/// Status and body: JSON or raw bytes.
#[derive(Debug)]
pub enum Out {
    Json(u16, Value),
    Bytes(Vec<u8>, String),
    /// A blob's bytes (or their encoding), its id and its decoded size; a large one's gate permit
    /// (flight.rs `blob_permit`), held until it's answered.
    Blob { data: Vec<u8>, oid: String, size: usize, permit: crate::flight::BlobPermit },
    /// A 200 JSON body already serialized (the gateway streams it through without parsing).
    JsonBytes(Vec<u8>),
}

pub fn handle(cfg: &Cfg, repo: &str, action: &str, body: &[u8]) -> Out {
    match (|| -> Res<Out> {
        let r: Req = serde_json::from_slice(body)?;
        let view = View::of(cfg, repo, &r.packs)?;
        let g = open(view.dir())?;
        let o = &r.op;
        Ok(match action {
            "log" => log(&g, o)?,
            "commits" => Out::Json(200, commits(&g, o)?),
            "tree" => tree(&g, o)?,
            "blob" => blob(&g, o)?,
            "highlight" => highlight(cfg, &g, o)?,
            "diff" => diff(cfg, &g, o)?,
            "rawdiff" => super::rawdiff::rawdiff(&g, o)?,
            "merge" => refused_for_tokens(merge(cfg, repo, g, o, None))?,
            "mergeability" => mergeability(g, o, None)?,
            "hunks" => hunks(&g, o)?,
            "suggest" => refused_for_tokens(suggest(cfg, repo, g, o))?,
            "tags" => Out::Json(200, super::tags::tags(&g, o)?),
            "dirs" => super::mirror::dirs(&g, o)?,
            "tree-delta" => super::mirror::tree_delta(&g, o)?,
            "push-hooks" => push_hooks(&g, o)?,
            _ => Out::Json(404, json!({"error": "not found"})),
        })
    })() {
        Ok(o) => o,
        Err(e) => Out::Json(500, json!({"error": e.to_string()})),
    }
}

pub(crate) fn not_found(what: &str) -> Out {
    Out::Json(404, json!({"error": format!("{what} not found")}))
}

/// Create `path` with `data` unless it exists, atomically: written to a temporary name, then
/// renamed, so a concurrent first open sees no file or the whole file, never an empty one
/// (a plain `fs::write` truncates first: "The reference at HEAD could not be decoded").
fn write_once(path: &std::path::Path, data: &str) -> std::io::Result<()> {
    if path.exists() {
        return Ok(());
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = path.with_file_name(format!(".{name}.{}", super::unique_id()));
    std::fs::write(&tmp, data)?;
    // Racing writers rename the same contents over each other: whichever lands, it's whole.
    std::fs::rename(&tmp, path).inspect_err(|_| {
        std::fs::remove_file(&tmp).ok();
    })
}

/// A view (`View`) is objects only; give it the minimum around them to open as a bare repository.
pub(crate) fn open(dir: &Path) -> Res<gix::Repository> {
    std::fs::create_dir_all(dir.join("objects/pack"))?;
    std::fs::create_dir_all(dir.join("refs/heads"))?;
    std::fs::create_dir_all(dir.join("refs/tags"))?;
    write_once(&dir.join("HEAD"), "ref: refs/heads/main\n")?;
    write_once(&dir.join("config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n")?;
    let mut r = gix::open_opts(dir, gix::open::Options::isolated())?;
    r.object_cache_size_if_unset(64 << 20);
    Ok(r)
}

pub(crate) fn oid(v: &Value, key: &str) -> Res<ObjectId> {
    let s = v.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing {key}"))?;
    Ok(ObjectId::from_hex(s.as_bytes())?)
}

pub(crate) fn oids(v: &Value, key: &str) -> Res<Vec<ObjectId>> {
    match v.get(key).and_then(Value::as_array) {
        None => Ok(vec![]),
        Some(a) => a
            .iter()
            .map(|x| Ok(ObjectId::from_hex(x.as_str().ok_or("bad oid")?.as_bytes())?))
            .collect(),
    }
}

pub(crate) fn sig(s: gix::actor::SignatureRef<'_>) -> Value {
    let t = s.time().map(|t| t.seconds).unwrap_or(0);
    json!({"name": s.name.to_str_lossy(), "email": s.email.to_str_lossy(), "at": t * 1000})
}

pub(crate) fn commit_json(c: &gix::Commit<'_>) -> Res<Value> {
    commit_value(&c.id, &c.decode()?)
}

/// A commit's JSON, as `commit_json`'s, from its decoded form.
pub(crate) fn commit_value(id: &gix::oid, d: &gix::objs::CommitRef<'_>) -> Res<Value> {
    let mut v = json!({
        "oid": id.to_string(),
        "tree": d.tree().to_string(),
        "parents": d.parents().map(|p| p.to_string()).collect::<Vec<_>>(),
        "author": sig(d.author()?),
        "committer": sig(d.committer()?),
        "message": d.message.to_str_lossy(),
    });
    // Provenance: the message's `Agent-Session` trailers (≤8, valid ones only), read here
    // rather than stored, so every path a commit arrives by carries them (session.rs).
    let (sessions, _) = super::session::trailers(d.message);
    if !sessions.is_empty() {
        v["sessions"] = json!(sessions);
    }
    Ok(v)
}

/// The log's caps (time, and commits read: skipped, listed or hidden).
pub(crate) const LOG_TIME: std::time::Duration = std::time::Duration::from_secs(10);
pub(crate) const LOG_COMMITS: usize = 100_000;

/// History from `start` (minus everything reachable from `hide`), newest first by commit time,
/// skipping through `after` (exclusive), at most `limit`; with `noMerges`, merge commits (more
/// than one parent) are walked through but not listed, and each commit that landed on the line by a
/// left-out merge carries `landedIn`: that merge, whose checks and push are the landing's.
pub(crate) fn log(g: &gix::Repository, o: &Value) -> Res<Out> {
    log_capped(g, o, LOG_TIME, LOG_COMMITS)
}

pub(crate) fn log_capped(g: &gix::Repository, o: &Value, time: std::time::Duration, max_commits: usize) -> Res<Out> {
    // Every commit read (skipped through `after`, or painted hidden) counts against the caps: an
    // `after` 900k commits deep took 3.0–3.4 s uncapped.
    let caps = super::code::Caps::new(g, time, max_commits);
    let res = log_page(&caps, &g.objects, o);
    if let Some(v) = caps.timeout("listing this page of history", LOG_ADVICE) {
        return Ok(Out::Json(422, v));
    }
    Ok(Out::Json(200, Value::Array(res?)))
}

/// What a log past its caps is told to do instead.
pub(crate) const LOG_ADVICE: &str = "Start nearer: list from an older commit (ref=<commit id>) rather than paging deep with after.";

/// The page of history `o` asks for (`log`): walked through `walk`, which counts what it reads
/// against the caps, and each commit listed read through `read`, which doesn't.
pub(crate) fn log_page(walk: &impl gix::objs::Find, read: &impl gix::objs::Find, o: &Value) -> Res<Vec<Value>> {
    let start = oids(o, "start")?;
    let hide = oids(o, "hide")?;
    let limit = o.get("limit").and_then(Value::as_u64).unwrap_or(50).min(1000) as usize;
    let after = o.get("after").and_then(Value::as_str).map(str::to_owned);
    let no_merges = o.get("noMerges").and_then(Value::as_bool).unwrap_or(false);
    let commits = gix::traverse::commit::Simple::new(start, walk)
        .sorting(gix::traverse::commit::simple::Sorting::ByCommitTime(Default::default()))?
        .hide(hide)?;
    let mut skipping = after.is_some();
    // With merges left out: the merge each commit landed in (walked newest first). A merge's first
    // parent is the line it landed on, so it inherits the merge's own landing (none on the start's
    // line); its other parents, and everything behind them until that line, landed in it. A commit
    // reached both ways keeps "none": it was on the line already.
    let mut landed: std::collections::HashMap<ObjectId, Option<ObjectId>> = std::collections::HashMap::new();
    let mut out = Vec::new();
    let mut buf = Vec::new();
    for info in commits {
        let info = info?;
        // Before the cursor too, so a page's first commit still knows the merge that landed it.
        let here = landed.get(&info.id).copied().flatten();
        let mut mark = |p: ObjectId, to: Option<ObjectId>| match landed.get(&p) {
            Some(None) => {}
            Some(Some(_)) if to.is_some() => {}
            _ => {
                landed.insert(p, to);
            }
        };
        if no_merges {
            for (i, p) in info.parent_ids.iter().enumerate() {
                mark(*p, if i == 0 { here } else { Some(here.unwrap_or(info.id)) });
            }
            if info.parent_ids.len() > 1 {
                continue;
            }
        }
        if skipping {
            if Some(info.id.to_string()) == after {
                skipping = false;
            }
            continue;
        }
        let data = read.try_find(&info.id, &mut buf)?.ok_or_else(|| format!("commit {} not found", info.id))?;
        let mut v = commit_value(&info.id, &gix::objs::CommitRef::from_bytes(data.data, gix::hash::Kind::Sha1)?)?;
        if let Some(m) = here {
            v["landedIn"] = json!(m.to_string());
        }
        out.push(v);
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

pub(crate) fn commits(g: &gix::Repository, o: &Value) -> Res<Value> {
    let mut out = Vec::new();
    for id in oids(o, "oids")? {
        out.push(match g.find_commit(id) {
            Ok(c) => commit_json(&c)?,
            Err(_) => Value::Null,
        });
    }
    Ok(Value::Array(out))
}

pub(crate) fn mode_str(m: gix::objs::tree::EntryMode) -> String {
    format!("{:06o}", m.value())
}

pub(crate) fn kind_str(m: gix::objs::tree::EntryMode) -> &'static str {
    if m.is_tree() {
        "tree"
    } else if m.is_commit() {
        "commit"
    } else {
        "blob"
    }
}

pub(crate) fn clean_path(o: &Value) -> String {
    o.get("path").and_then(Value::as_str).unwrap_or("").trim_matches('/').to_owned()
}

pub(crate) fn tree_at<'r>(g: &'r gix::Repository, commit: ObjectId, path: &str) -> Res<Option<gix::Tree<'r>>> {
    let root = g.find_commit(commit)?.tree()?;
    if path.is_empty() {
        return Ok(Some(root));
    }
    match root.lookup_entry_by_path(path)? {
        Some(e) if e.mode().is_tree() => Ok(Some(g.find_tree(e.object_id())?)),
        _ => Ok(None),
    }
}

/// `{commit, path, recursive?, limit?}` → `{commit, path, entries, truncated, total}`. At most
/// `limit` entries (default and most: `MAX_TREE`, GitHub's git/trees limit); past it `truncated`.
/// `total` counts a directory's entries (cheap: no object reads past the limit), or is null for
/// a truncated recursive listing, which stops walking at the limit.
pub(crate) fn tree(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = oid(o, "commit")?;
    let path = clean_path(o);
    let recursive = o.get("recursive").and_then(Value::as_bool).unwrap_or(false);
    let limit = o.get("limit").and_then(Value::as_u64).map_or(MAX_TREE, |n| (n as usize).min(MAX_TREE));
    let Some(t) = tree_at(g, commit, &path)? else { return Ok(not_found("directory")) };
    let mut entries = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    let mut stack = vec![(path.clone(), t.id)];
    'walk: while let Some((dir, id)) = stack.pop() {
        let t = g.find_tree(id)?;
        for e in t.decode()?.entries.iter() {
            total += 1;
            if entries.len() >= limit {
                truncated = true;
                if recursive {
                    break 'walk;
                }
                continue;
            }
            let name = e.filename.to_str_lossy().into_owned();
            let p = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
            let size = if e.mode.is_blob() || e.mode.is_link() {
                Some(g.find_header(e.oid)?.size())
            } else {
                None
            };
            if recursive && e.mode.is_tree() {
                stack.push((p.clone(), e.oid.to_owned()));
            }
            entries.push(json!({"name": name, "path": p, "type": kind_str(e.mode), "mode": mode_str(e.mode),
                "oid": e.oid.to_string(), "size": size}));
        }
    }
    if recursive {
        entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    }
    let total = if recursive && truncated { Value::Null } else { json!(total) };
    Ok(Out::Json(200, json!({"commit": commit.to_string(), "path": path, "entries": entries, "truncated": truncated, "total": total})))
}

/// A read the gate turned away: 503, for the caller to try again.
pub(crate) fn busy_answer(busy: &crate::flight::Busy) -> Out {
    Out::Json(503, json!({"type": "busy", "error": busy.to_string()}))
}

/// `{commit, path, head?}` → the file's bytes (at most `head` of them), `x-githost-oid` and
/// `x-githost-size` (the whole size).
pub(crate) fn blob(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = oid(o, "commit")?;
    let path = clean_path(o);
    let root = g.find_commit(commit)?.tree()?;
    let Some(e) = root.lookup_entry_by_path(&path)? else { return Ok(not_found("file")) };
    if !(e.mode().is_blob() || e.mode().is_link()) {
        return Ok(not_found("file"));
    }
    // Sized from its header first: past MAX_BLOB (GitHub's 100 MB) it is refused, never inflated.
    let size = g.find_header(e.object_id())?.size();
    if size > crate::code::MAX_BLOB {
        return Ok(Out::Json(413, json!({"error": "blob too large", "size": size, "oid": e.object_id().to_string()})));
    }
    // Held until the answer is made: a large read counts against the builds' memory (flight.rs).
    let permit = match crate::flight::blob_permit(size, false) {
        Ok(p) => p,
        Err(busy) => return Ok(busy_answer(&busy)),
    };
    // `head`: only the first `head` bytes cross (the gateway's /api blob inlines at most 1 MiB);
    // `x-githost-size` always carries the whole size. Large answers go out chunked, with no
    // content-length, so without it the gateway had to read every byte to count them (#104).
    let mut data = g.find_blob(e.object_id())?.detach().data;
    let size = data.len();
    let n = o.get("head").and_then(Value::as_u64).map_or(size, |h| (h as usize).min(size));
    data.truncate(n);
    Ok(Out::Blob { data, oid: e.object_id().to_string(), size, permit })
}

/// `{commit, path}` → `{oid, language, lines}`: the file as highlighted HTML lines
/// (see `highlight.rs`), or `language: null, lines: null` when it isn't highlighted.
pub(crate) fn highlight(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = oid(o, "commit")?;
    let path = clean_path(o);
    let root = g.find_commit(commit)?.tree()?;
    let Some(e) = root.lookup_entry_by_path(&path)? else { return Ok(not_found("file")) };
    if !e.mode().is_blob() {
        return Ok(not_found("file"));
    }
    let id = e.object_id();
    // The grammar depends on the file name, so the cache key is the blob and the name's extension.
    let ext: String = path.rsplit('/').next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.').collect();
    let cache = cfg.data.join("cache").join("highlight").join(format!("{id}-{ext}.json"));
    if let Ok(v) = std::fs::read(&cache).map_err(|_| ()).and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|_| ())) {
        return Ok(Out::Json(200, v));
    }
    // Past highlight's MAX_BYTES it isn't highlighted: said from the header, the blob unread.
    let too_large = g.find_header(id)?.size() > super::highlight::MAX_BYTES as u64;
    let (language, lines) = if too_large {
        (None, None)
    } else {
        match super::highlight::highlight(&path, &g.find_blob(id)?.data) {
            Some((l, lines)) => (Some(l), Some(lines)),
            None => (None, None),
        }
    };
    let mut v = json!({"oid": id.to_string(), "language": language, "lines": lines});
    if too_large {
        v["tooLarge"] = json!(true);
    }
    if let Some(dir) = cache.parent() {
        let tmp = dir.join(format!(".{}", super::unique_id()));
        if std::fs::create_dir_all(dir).is_ok() && std::fs::write(&tmp, serde_json::to_vec(&v)?).is_ok() {
            std::fs::rename(&tmp, &cache).ok();
        }
    }
    Ok(Out::Json(200, v))
}

/// Most entries a tree listing returns before it says `truncated` (GitHub's git/trees: 100,000).
pub(crate) const MAX_TREE: usize = 100_000;

pub(crate) const PATCH_LIMIT: usize = 1 << 20;

pub(crate) fn is_binary(d: &[u8]) -> bool {
    d[..d.len().min(8000)].contains(&0)
}

/// A side's bytes: none for no blob (the null id) or a submodule; a blob that isn't here is an
/// error, never empty, so a read over too few packs fails rather than answering wrong.
pub(crate) fn blob_data(g: &gix::Repository, id: &gix::oid, mode: gix::objs::tree::EntryMode) -> Res<Vec<u8>> {
    if mode.is_commit() || id.is_null() {
        return Ok(Vec::new());
    }
    Ok(g.find_blob(id)?.data.clone())
}

pub(crate) fn file_diff(path: String, old_path: Option<String>, status: &str, old: &[u8], new: &[u8], ws: Whitespace) -> Value {
    if is_binary(old) || is_binary(new) {
        return json!({"path": path, "oldPath": old_path, "status": status, "additions": 0, "deletions": 0,
            "binary": true, "patch": null});
    }
    let d = LineDiff::new(old, new, ws);
    let patch = if old.len() + new.len() > 4 * PATCH_LIMIT { None } else { d.hunks().ok().filter(|p| p.len() <= PATCH_LIMIT) };
    json!({"path": path, "oldPath": old_path, "status": status, "additions": d.additions(),
        "deletions": d.deletions(), "binary": false, "patch": patch})
}

/// Most changes a tree diff lists before it stops (GitHub stops a pull request's files at 3,000):
/// the list holds no blobs, but a change of a million files shouldn't list them all.
pub(crate) const MAX_CHANGES: usize = 3_000;
/// A side larger than this is never loaded to diff (it's sized from its object header).
pub(crate) const FILE_SIZE: u64 = 4 << 20;
/// Lockfiles: changed in bulk by tools, read by no one, so left out of a diff until asked for.
const GENERATED: &[&str] = &[
    "Cargo.lock", "pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lockb", "bun.lock",
    "composer.lock", "Gemfile.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "go.sum", "flake.lock", "mix.lock",
    "pubspec.lock", "Podfile.lock", "packages.lock.json", "gradle.lockfile",
];

pub(crate) fn is_generated(path: &str) -> bool {
    GENERATED.contains(&path.rsplit('/').next().unwrap_or(path))
}

/// What one diff read shows inline, and what it reads to say so (design-head's large-diff rule;
/// plat-limits2's read bounds). Patches come for the first files until `files`, `lines` changed
/// lines or `bytes` of patch run out, whichever comes first; after that, every file's patch is
/// left out (`omitted: "budget"`). A file past `file_lines` changed lines, or a side past
/// FILE_SIZE, is left out on its own (`"large"`) without spending the budget. Highlighting spends
/// from it too: only an inline patch is highlighted. `read` bounds the blob bytes loaded at all,
/// for counts as much as patches: past it a file's counts are null.
pub(crate) struct Budget {
    files: usize,
    lines: usize,
    bytes: usize,
    read: u64,
    file_lines: usize,
    spent: bool,
    /// Asked for by name ("Load diff"): a lockfile comes like any other file.
    asked: bool,
}

impl Budget {
    /// A page of a compare, a commit or a pull request's files: about 50 files, 3,000 lines or
    /// 2 MiB of patch inline; 500 changed lines a file; 64 MiB read.
    pub(crate) fn page() -> Self {
        Budget { files: 50, lines: 3_000, bytes: 2 << 20, read: 64 << 20, file_lines: 500, spent: false, asked: false }
    }
    /// One file asked for on its own ("Load diff"): up to 20,000 changed lines and PATCH_LIMIT.
    pub(crate) fn one() -> Self {
        Budget { files: 1, lines: 20_000, bytes: PATCH_LIMIT, read: 2 * FILE_SIZE, file_lines: 20_000, spent: false, asked: true }
    }
    /// Counting only (a pull request's size): no patches, `read` bounds the blobs loaded.
    pub(crate) fn counts() -> Self {
        Budget { files: 0, lines: 0, bytes: 0, read: 64 << 20, file_lines: 0, spent: true, asked: false }
    }
}

/// One change of a tree diff: (path, old path, status, (old blob, mode), (new blob, mode)).
type Side = (ObjectId, gix::objs::tree::EntryMode);
pub(crate) struct Changed {
    pub(crate) path: String,
    pub(crate) from: Option<String>,
    pub(crate) status: &'static str,
    pub(crate) old: Side,
    pub(crate) new: Side,
}

/// A tree diff's changed files (no trees), sorted by path, stopping once more than `cap` are
/// listed: → (changes, more than `cap`). Listing reads trees only, never blobs.
pub(crate) fn tree_changes(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId, cap: usize, copies_as: &'static str) -> Res<(Vec<Changed>, bool)> {
    use gix::object::tree::diff::ChangeDetached as C;
    let old_tree = match old {
        Some(id) => g.find_tree(id)?,
        None => g.empty_tree(),
    };
    let new_tree = g.find_tree(new)?;
    let null = ObjectId::null(g.object_hash());
    let mut out: Vec<Changed> = Vec::new();
    let mut more = false;
    let walked = old_tree.changes()?.for_each_to_obtain_tree(&new_tree, |c| {
        if c.entry_mode().is_tree() {
            return Ok(std::ops::ControlFlow::Continue(()));
        }
        if out.len() >= cap {
            more = true;
            return Ok(std::ops::ControlFlow::Break(()));
        }
        out.push(match c.detach() {
            C::Addition { location, entry_mode, id, .. } => Changed { path: location.to_string(), from: None, status: "added", old: (null, entry_mode), new: (id, entry_mode) },
            C::Deletion { location, entry_mode, id, .. } => Changed { path: location.to_string(), from: None, status: "deleted", old: (id, entry_mode), new: (null, entry_mode) },
            C::Modification { location, previous_entry_mode, previous_id, entry_mode, id, .. } => {
                Changed { path: location.to_string(), from: None, status: "modified", old: (previous_id, previous_entry_mode), new: (id, entry_mode) }
            }
            C::Rewrite { source_location, source_entry_mode, source_id, entry_mode, id, location, copy, .. } => Changed {
                path: location.to_string(),
                from: Some(source_location.to_string()),
                status: if copy { copies_as } else { "renamed" },
                old: (source_id, source_entry_mode),
                new: (id, entry_mode),
            },
        });
        Ok(std::ops::ControlFlow::Continue(()))
    });
    // Stopped at the cap, the walk answers "cancelled": that's the cap, not a failure.
    if let Err(e) = walked
        && !more
    {
        return Err(e.into());
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok((out, more))
}

/// A blob's size from its object header (nothing loaded): 0 for none or a submodule; one that
/// isn't here is an error.
fn side_size(g: &gix::Repository, (id, mode): &Side) -> Res<u64> {
    Ok(if id.is_null() || mode.is_commit() { 0 } else { g.find_header(*id)?.size() })
}

/// One changed file as a diff read returns it: `{path, oldPath, status, additions, deletions,
/// binary, patch, lines, omitted, sha, changes}`. Its header (path, status, counts) always; its
/// patch, and `hl`, only within `budget`. `omitted`: null (inline), "budget", "large", "binary",
/// "generated", or "whitespace" (with whitespace hidden, its only change was whitespace). `additions`, `deletions`, `lines` and `changes` are null where it wasn't read.
pub(crate) fn budgeted(g: &gix::Repository, c: &Changed, budget: &mut Budget, ws: Whitespace, hl: Option<&mut super::code::DiffHl>) -> Res<Value> {
    let (osize, nsize) = (side_size(g, &c.old)?, side_size(g, &c.new)?);
    let sha = if c.status == "deleted" { c.old.0 } else { c.new.0 }.to_string();
    let head = |omitted: &str| {
        json!({"path": c.path, "oldPath": c.from, "status": c.status, "additions": null, "deletions": null, "binary": false,
            "patch": null, "lines": null, "changes": null, "omitted": omitted, "sha": sha})
    };
    if osize > FILE_SIZE || nsize > FILE_SIZE {
        return Ok(head("large"));
    }
    if osize + nsize > budget.read {
        return Ok(head(if budget.spent { "budget" } else { "large" }));
    }
    budget.read -= osize + nsize;
    let od = blob_data(g, &c.old.0, c.old.1)?;
    let nd = blob_data(g, &c.new.0, c.new.1)?;
    let mut v = file_diff(c.path.clone(), c.from.clone(), c.status, &od, &nd, ws);
    let lines = v["additions"].as_u64().unwrap_or(0) + v["deletions"].as_u64().unwrap_or(0);
    v["lines"] = json!(lines);
    v["changes"] = json!(lines);
    v["sha"] = json!(sha);
    let patch_len = v["patch"].as_str().map_or(0, str::len);
    let lines = lines as usize;
    let omitted = if v["binary"] == json!(true) {
        Some("binary")
    } else if ws == Whitespace::Hidden && lines == 0 && od != nd {
        // Listed still, and saying why there's nothing to show (GitHub: "Whitespace-only changes").
        Some("whitespace")
    } else if !budget.asked && is_generated(&c.path) {
        Some("generated")
    } else if v["patch"].is_null() || lines > budget.file_lines {
        Some("large")
    } else if budget.spent || budget.files == 0 || lines > budget.lines || patch_len > budget.bytes {
        budget.spent = true;
        Some("budget")
    } else {
        budget.files -= 1;
        budget.lines -= lines;
        budget.bytes -= patch_len;
        None
    };
    match omitted {
        Some(why) => {
            v["patch"] = Value::Null;
            v["omitted"] = json!(why);
        }
        None => {
            v["omitted"] = Value::Null;
            if let Some(h) = hl {
                h.annotate(&mut v, c.from.as_deref().unwrap_or(&c.path), &c.path, (&c.old.0, &od), (&c.new.0, &nd));
            }
        }
    }
    Ok(v)
}

/// A tree diff, sorted by path, listed up to MAX_CHANGES (`more` past it). With `range` (offset,
/// count), only those files are built, each through one `Budget::page()`; the list itself reads no
/// blobs, so memory and work follow the page. With `stats`, the files' additions and deletions are
/// summed within `Budget::counts()`: `partial` when a file couldn't be read or the list was cut.
pub(crate) struct Paged {
    pub(crate) files: Vec<Value>,
    pub(crate) total: usize,
    pub(crate) more: bool,
    pub(crate) stats: Option<(u64, u64, bool)>,
}

#[cfg(test)]
pub(crate) fn diff_trees(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId, hl: Option<&mut super::code::DiffHl>) -> Res<Vec<Value>> {
    Ok(diff_paged(g, old, new, None, false, Whitespace::Shown, hl)?.files)
}

pub(crate) fn diff_paged(
    g: &gix::Repository,
    old: Option<ObjectId>,
    new: ObjectId,
    range: Option<(usize, usize)>,
    stats: bool,
    ws: Whitespace,
    mut hl: Option<&mut super::code::DiffHl>,
) -> Res<Paged> {
    let (changes, more) = tree_changes(g, old, new, MAX_CHANGES, "added")?;
    let total = changes.len();
    let (from_i, count) = range.unwrap_or((0, total));
    let mut files = Vec::new();
    let mut budget = Budget::page();
    let page: Vec<&Changed> = changes.iter().skip(from_i).take(count).collect();
    if let Some(h) = hl.as_deref_mut() {
        h.prewarm(g, &page);
    }
    for c in page {
        files.push(budgeted(g, c, &mut budget, ws, hl.as_deref_mut())?);
    }
    let stats = if stats {
        let mut counting = Budget::counts();
        let (mut adds, mut dels, mut partial) = (0u64, 0u64, more);
        for c in &changes {
            let v = budgeted(g, c, &mut counting, ws, None)?;
            match (v["additions"].as_u64(), v["deletions"].as_u64()) {
                (Some(a), Some(d)) => (adds, dels) = (adds + a, dels + d),
                _ => partial = true,
            }
        }
        Some((adds, dels, partial))
    } else {
        None
    };
    Ok(Paged { files, total, more, stats })
}

/// Most files one `diff` call builds (GitHub's per_page limit for a pull request's files).
const MAX_DIFF_PAGE: u64 = 100;

/// `{head, base?, hl?, page?, perPage?, stats?}`: with `base`, diff from merge-base(base, head) to
/// head; otherwise from head's first parent (or the empty tree). `ignoreWhitespace` (default
/// false): lines that differ only in whitespace aren't changes (linediff.rs). → `{mergeBase, files, totalFiles,
/// additions?, deletions?}`: `files` only the page asked for (perPage default and most 100), sums with `stats`. `hl` (default false): each file's `hl`, per-line
/// highlighting tokens as compare's files[] carry them (code.rs DiffHl: its cache and budget).
pub(crate) fn diff(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    diff_with(cfg, g, o, &|b, h| super::code::merge_base(g, b, h))
}

/// A merge base, or the 422 body past its caps (code.rs merge_base).
pub(crate) type MergeBase<'a> = dyn Fn(ObjectId, ObjectId) -> Result<Option<ObjectId>, Value> + 'a;

pub(crate) fn diff_with(cfg: &Cfg, g: &gix::Repository, o: &Value, merge_base: &MergeBase) -> Res<Out> {
    let head = oid(o, "head")?;
    let hc = g.find_commit(head)?;
    let (from, mb) = if o.get("base").is_some_and(|b| !b.is_null()) {
        let base = oid(o, "base")?;
        let mb = match merge_base(base, head) {
            Ok(mb) => mb,
            Err(v) => return Ok(Out::Json(422, v)),
        };
        (mb, mb)
    } else {
        (hc.parent_ids().next().map(|p| p.detach()), None)
    };
    let old_tree = match from {
        Some(c) => Some(g.find_commit(c)?.tree_id()?.detach()),
        None => None,
    };
    let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| super::code::DiffHl::new(cfg));
    // `perPage` (≤ 100; 0: no files) and `page` (from 1): only that page's files are built.
    // Absent, perPage is MAX_DIFF_PAGE: no call builds more than that many patches.
    let per_page = o.get("perPage").and_then(Value::as_u64).unwrap_or(MAX_DIFF_PAGE).min(MAX_DIFF_PAGE) as usize;
    let page = o.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
    let range = Some(((page - 1).saturating_mul(per_page), per_page));
    let stats = o.get("stats").and_then(Value::as_bool).unwrap_or(false);
    let d = diff_paged(g, old_tree, hc.tree_id()?.detach(), range, stats, Whitespace::of(o), hl.as_mut())?;
    let mut v = json!({"mergeBase": mb.map(|m| m.to_string()), "files": d.files, "totalFiles": d.total, "truncated": d.more});
    if let Some((a, del, partial)) = d.stats {
        v["additions"] = json!(a);
        v["deletions"] = json!(del);
        v["statsPartial"] = json!(partial);
    }
    super::code::DiffHl::say_late(hl.as_ref(), &mut v);
    Ok(Out::Json(200, v))
}

/// `{key, ours, theirs, method?, fastForward?, dryRun, message, name, email, author?: {name, email}, now?, carry?}`
/// → `{method, oid, conflicts, conflictCommit?, commits?, pack?: {key, objects, bytes}, commit?}`; the pack is
/// stored in R2 under `key`. `method` in: "merge" (default), "squash", "rebase" (see `merge.rs`).
/// `carry: true` (a fork's pull, `theirs` in the head's packs): the pack also holds everything
/// reachable from `theirs` and not from `ours`, a fast-forward's included, so the base holds the
/// head's objects its new commits point at. Past `max_objects` (the class's limit) it is a 422
/// with `cap: "objects"`, before anything is written, and a dry run answers it too.
/// `method` out: "up-to-date" (theirs already in ours), "fast-forward", the method asked for, or
/// "conflict" (with the paths, and for rebase the head-side commit that conflicted).
pub(crate) fn merge(cfg: &Cfg, repo: &str, g: gix::Repository, o: &Value, max_objects: Option<u64>) -> Res<Out> {
    use super::merge::{Method, Opts, Outcome, Who, run};
    let ours = oid(o, "ours")?;
    let theirs = oid(o, "theirs")?;
    let dry = o.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
    let carry = o.get("carry").and_then(Value::as_bool) == Some(true);
    if carry
        && let Some(refusal) = carry_capped(&g, ours, theirs, max_objects)?
    {
        return Ok(Out::Json(422, refusal));
    }
    let method = Method::parse(o.get("method").and_then(Value::as_str))?;
    let s = |v: &Value, k: &str, d: &str| v.get(k).and_then(Value::as_str).unwrap_or(d).to_owned();
    let author = o.get("author").filter(|a| a.is_object()).map(|a| Who { name: s(a, "name", "githost"), email: s(a, "email", "githost@githost") });
    let opts = Opts {
        method,
        fast_forward: o.get("fastForward").and_then(Value::as_bool).unwrap_or(true),
        message: s(o, "message", if method == Method::Squash { "Squash" } else { "Merge" }),
        merger: Who { name: s(o, "name", "githost"), email: s(o, "email", "githost@githost") },
        author,
        now: new_commit_time(o)?,
        write: !dry,
        sessions: o.get("sessions").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).take(20).map(str::to_owned).collect()).unwrap_or_default(),
        deadline: None,
    };
    let g = if dry { g.with_object_memory() } else { g };
    // The new tip as a commit (`commit_json`), for callers that describe it (the merge queue's
    // merge_group.head_commit); never on a dry run, whose objects are in memory only.
    let described = |id: ObjectId| -> Res<Value> { if dry { Ok(Value::Null) } else { commit_json(&g.find_commit(id)?) } };
    let outcome = match run(&g, ours, theirs, &opts) {
        Ok(out) => out,
        Err(e) => return too_far(e),
    };
    let (method, commit, commits, rewritten) = match outcome {
        Outcome::UpToDate => {
            return Ok(Out::Json(200, json!({"method": "up-to-date", "oid": ours.to_string(), "conflicts": [], "conflictsTotal": 0, "commit": described(ours)?, "rewritten": []})));
        }
        Outcome::FastForward(t) => {
            let mut v = json!({"method": "fast-forward", "oid": t.to_string(), "conflicts": [], "conflictsTotal": 0, "commit": described(t)?, "rewritten": []});
            // A fork's fast-forward: the head's own objects, which the base doesn't hold.
            if carry && !dry {
                v["pack"] = store_pack(cfg, repo, &g, o, &[t], &[ours])?;
            }
            merge_hooks(&g, o, ours, t, &mut v);
            return Ok(Out::Json(200, v));
        }
        Outcome::Conflict { paths, total, commit } => {
            return Ok(Out::Json(
                200,
                json!({"method": "conflict", "oid": null, "conflicts": paths, "conflictsTotal": total, "conflictCommit": commit.map(|c| c.to_string()), "rewritten": []}),
            ));
        }
        Outcome::Created { method, oid, commits, rewritten } => match oid {
            None => return Ok(Out::Json(200, json!({"method": method.as_str(), "oid": null, "conflicts": [], "conflictsTotal": 0, "commits": commits, "rewritten": []}))),
            Some(c) => (method, c, commits, rewritten),
        },
    };
    // A fork's pull carries the head's objects; within one repository the base holds them.
    let pack = if carry { store_pack(cfg, repo, &g, o, &[commit, theirs], &[ours])? } else { store_pack(cfg, repo, &g, o, &[commit], &[ours, theirs])? };
    let mut v = json!({
        "method": method.as_str(), "oid": commit.to_string(), "conflicts": [], "conflictsTotal": 0, "commits": commits, "pack": pack,
        "commit": described(commit)?,
        // Provenance: rebase's [old, new] pairs, so the gateway copies each original's session.
        "rewritten": rewritten.iter().map(|(a, b)| [a.to_string(), b.to_string()]).collect::<Vec<_>>(),
    });
    merge_hooks(&g, o, ours, commit, &mut v);
    Ok(Out::Json(200, v))
}

/// Push hooks on a merge (the gateway judges it before the base moves): with `hooks: {ref, spec?,
/// head?}` in the request, the answer's `hooks` is push_hooks' for `ref` moving `ours` → `tip`, from
/// the objects this merge just wrote. Never on a dry run.
fn merge_hooks(g: &gix::Repository, o: &Value, ours: ObjectId, tip: ObjectId, v: &mut Value) {
    let Some(h) = o.get("hooks").filter(|h| h.is_object()) else { return };
    if o.get("dryRun").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let Some(r) = h.get("ref").and_then(Value::as_str) else { return };
    let commands = [(r.to_owned(), ours.to_string(), tip.to_string())];
    v["hooks"] = match hooks_answer(&g.objects, h, &commands) {
        Ok(a) => serde_json::to_value(&a).unwrap_or(Value::Null),
        Err((_, e)) => json!({"error": e}),
    };
}

/// Store the objects reachable from `tip` and not from `common` as a pack: in R2 under the
/// request's `key` (never in a response: bounded bodies), and in the cache under the same key, so
/// the cache matches the gateway's pack list. → `{key, objects, bytes}`.
/// A new commit's time, seconds since the epoch: the caller's `now` when it sends one (the gateway
/// does, so its commits carry the host's clock, the one its ref log and events record), else this
/// machine's.
fn new_commit_time(o: &Value) -> Res<i64> {
    match o.get("now").and_then(Value::as_i64) {
        Some(t) => Ok(t),
        None => Ok(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64),
    }
}

/// Past `max`, objects reachable from `theirs` and not from `ours`: the 422 body, without
/// counting further (the walk stops at the cap, so a fork that rewrote everything costs no more).
fn carry_capped(g: &gix::Repository, ours: ObjectId, theirs: ObjectId, max: Option<u64>) -> Res<Option<Value>> {
    let Some(max) = max else { return Ok(None) };
    let max = usize::try_from(max).unwrap_or(usize::MAX);
    let mut commits = Vec::new();
    for info in g.rev_walk([theirs]).with_hidden([ours]).all()? {
        commits.push(info?.id);
        if commits.len() > max {
            break;
        }
    }
    let n = if commits.len() > max {
        commits.len()
    } else {
        super::count(&odb_at(g.objects.store_ref().path())?, commits, gix_pack::data::output::count::objects::ObjectExpansion::TreeAdditionsComparedToAncestor)?.len()
    };
    if n <= max {
        return Ok(None);
    }
    Ok(Some(json!({
        "error": format!("The pull carries more than {max} objects, this repository's limit for one merge: merge it with git, by pushing the head's branch to the base."),
        "cap": "objects", "objects": n, "limit": max,
    })))
}

/// Store what `tips` reach and `common` don't, as the key `o` names: read from `g`, where a merge's new
/// objects are, and kept in the repository's cache.
fn store_pack(cfg: &Cfg, repo: &str, g: &gix::Repository, o: &Value, tips: &[ObjectId], common: &[ObjectId]) -> Res<Value> {
    let db = odb_at(g.objects.store_ref().path())?;
    store(cfg, repo, o, |file| super::write_pack_between(&db, tips, common, file))
}

/// Store `objects` as a pack of their own, whole, as `store_pack` stores a merge's.
pub(crate) fn store_objects(cfg: &Cfg, repo: &str, o: &Value, objects: &[githost_commit::Obj]) -> Res<Value> {
    let (pack, _) = githost_commit::pack(objects)?;
    store(cfg, repo, o, |file| Ok(file.write_all(&pack)?))
}

/// A merge or a make refused because what it made holds githost's own tokens (store): a 422 that names what
/// was found and where (leaked.rs Found, never a token's text), with nothing stored.
pub(crate) fn refused_for_tokens(made: Res<Out>) -> Res<Out> {
    match made {
        Err(e) => match e.downcast::<super::leaked::TokensFound>() {
            Ok(t) => Ok(Out::Json(422, json!({"error": t.to_string(), "tokens": t.found, "tokensMore": t.more}))),
            Err(e) => Err(e),
        },
        ok => ok,
    }
}

fn store(cfg: &Cfg, repo: &str, o: &Value, write: impl FnOnce(&mut dyn std::io::Write) -> Res<()>) -> Res<Value> {
    let key = o.get("key").and_then(Value::as_str).ok_or("key required")?;
    if !super::valid_key(key, repo) {
        return Err("invalid pack key".into());
    }
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let path = tmp.join(format!("new-{}.pack", key.replace('/', "_")));
    // Removed on every way out, a refusal's included: what was refused may hold a token.
    let _cleanup = super::RemoveOnDrop(path.clone());
    {
        let mut file = std::io::BufWriter::new(std::fs::File::create(&path)?);
        write(&mut file)?;
        std::io::Write::flush(&mut file)?;
    }
    let bytes = std::fs::metadata(&path)?.len();
    // What was made, looked through whole before any of it is stored, as receive does a push, for
    // githost's own tokens.
    // Clean, it's uploaded, then moved into the repository's cache as the same pass indexed it.
    let look = tmp.join(format!("look-{}", key.replace('/', "_")));
    let into = super::objects_dir(cfg, repo).join("pack");
    let indexed = super::look_made(&look, &path, &into, || super::upload(cfg, key, &path))?;
    // Stored with its index, or not at all (the delete takes both).
    if let Some(i) = &indexed.index_path
        && let Err(e) = super::ranged::store_index(cfg, key, i)
    {
        super::delete_object(cfg, key);
        return Err(e);
    }
    super::record(cfg, repo, key, &indexed)?;
    Ok(json!({"key": key, "objects": indexed.index.num_objects, "bytes": bytes}))
}

/// `{ours, theirs, methods?, owners?}` → `{<method>: {state, conflicts, conflictCommit?}}` for each
/// method (default all three): what merging theirs into ours by that method would do, nothing
/// written. state: "up-to-date", "fast-forward", "clean" or "conflict". Squash conflicts exactly
/// when a merge does (same merged tree), so they share one tree merge. With `owners: true`, also
/// `owners`: the code owners the change needs, from CODEOWNERS at ours (see `owners.rs`). With
/// `paths: N`, also `paths: {paths, truncated}`: the paths the change makes, at most N. With
/// `size: true`, also `size: {commits?, files, additions, deletions}`: merge-base(ours, theirs)..theirs
/// (`commits` left out when they're too many to count).
/// A merge's error as the answer: past the merge base's caps, compare's 422 with what to do
/// (a clear, final answer, not a failure to retry); anything else stays an error.
fn too_far(e: Box<dyn std::error::Error + Send + Sync>) -> Res<Out> {
    match e.downcast::<super::merge::MergeBaseTooFar>() {
        Ok(far) => Ok(Out::Json(422, far.0)),
        Err(e) => Err(e),
    }
}

/// Most a mergeability check spends replaying a rebase: well inside Repo's 40 s for the engine
/// (engine-deadline.ts), with merge, squash and the sums beside it. Past it, rebase alone answers
/// unavailable, as past REBASE_LIMIT.
const REBASE_CHECK: std::time::Duration = std::time::Duration::from_secs(15);

pub(crate) fn mergeability(g: gix::Repository, o: &Value, max_objects: Option<u64>) -> Res<Out> {
    use super::merge::{Method, Opts, Outcome, Who, run};
    let started = std::time::Instant::now();
    let ours = oid(o, "ours")?;
    let theirs = oid(o, "theirs")?;
    // `carry: true` (a fork's pull): the merge would carry the head's objects, so past the
    // class's object limit it would refuse; this answers that refusal, so the pull page never
    // offers a merge that refuses.
    if o.get("carry").and_then(Value::as_bool) == Some(true)
        && let Some(refusal) = carry_capped(&g, ours, theirs, max_objects)?
    {
        return Ok(Out::Json(422, refusal));
    }
    let methods: Vec<Method> = match o.get("methods").and_then(Value::as_array) {
        None => vec![Method::Merge, Method::Squash, Method::Rebase],
        Some(a) => a.iter().map(|m| Method::parse(m.as_str())).collect::<Res<_>>()?,
    };
    let want_owners = o.get("owners").and_then(Value::as_bool) == Some(true);
    // `paths: N`: the paths the change makes (merge-base(ours, theirs)..theirs), at most N, with
    // `truncated`; one tree diff shared with the code owners. `unrelated`: the two share no commit,
    // so the paths are every file of `theirs`, which says nothing of what it changes.
    let want_paths = o.get("paths").and_then(Value::as_u64).map(|n| n.min(super::owners::MAX_PATHS as u64) as usize);
    let (owners, paths) = match want_paths {
        Some(n) => {
            let (all, from) = super::owners::changed_paths_from(&g, ours, theirs, super::owners::MAX_PATHS)?;
            let owners = if want_owners { Some(super::owners::for_merge(&g, ours, theirs, Some(&all))?) } else { None };
            let shown = &all[..all.len().min(n)];
            let mut p = json!({"paths": shown, "truncated": all.len() > n});
            if from.is_none() {
                p["unrelated"] = json!(true);
            }
            (owners, Some(p))
        }
        None => (if want_owners { Some(super::owners::for_merge(&g, ours, theirs, None)?) } else { None }, None),
    };
    // `size: true`: the change's size, merge-base(ours, theirs)..theirs as the pull request's diff
    // counts it (`diff` with `base` and `stats`), so one call answers mergeability and size.
    let size = if o.get("size").and_then(Value::as_bool) == Some(true) {
        let mb = match super::code::merge_base(&g, ours, theirs) {
            Ok(mb) => mb,
            Err(v) => return Ok(Out::Json(422, v)),
        };
        let old_tree = match mb {
            Some(c) => Some(g.find_commit(c)?.tree_id()?.detach()),
            None => None,
        };
        let new_tree = g.find_commit(theirs)?.tree_id()?.detach();
        // A pull request's size counts every change, whitespace included, as GitHub's does.
        let d = diff_paged(&g, old_tree, new_tree, Some((0, 0)), true, Whitespace::Shown, None)?;
        let (a, del, partial) = d.stats.unwrap_or((0, 0, false));
        let mut size = json!({"files": d.total, "additions": a, "deletions": del});
        // What both sides share: whether the base moved on in code since is the caller's to say.
        if let Some(c) = mb {
            size["base"] = json!(c.to_string());
        }
        if let Some(n) = super::code::commits_ahead(&g, ours, theirs)? {
            size["commits"] = json!(n);
        }
        // Only when the sums don't cover the whole change (past the list or the read budget).
        if partial || d.more {
            size["partial"] = json!(true);
        }
        Some(size)
    } else {
        None
    };
    let g = g.with_object_memory();
    let opts = |method| Opts {
        method,
        fast_forward: true,
        message: String::new(),
        merger: Who { name: "githost".into(), email: "githost@githost".into() },
        author: None,
        now: 0,
        write: false,
        sessions: Vec::new(),
        // A rebase replays every commit; its check stops at the budget (rebase alone unavailable).
        deadline: (method == Method::Rebase).then(|| started + REBASE_CHECK),
    };
    let state = |out: Outcome| match out {
        Outcome::UpToDate => json!({"state": "up-to-date", "conflicts": [], "conflictsTotal": 0}),
        Outcome::FastForward(_) => json!({"state": "fast-forward", "conflicts": [], "conflictsTotal": 0}),
        Outcome::Created { .. } => json!({"state": "clean", "conflicts": [], "conflictsTotal": 0}),
        Outcome::Conflict { paths, total, commit } => {
            json!({"state": "conflict", "conflicts": paths, "conflictsTotal": total, "conflictCommit": commit.map(|c| c.to_string())})
        }
    };
    let mut res = serde_json::Map::new();
    let mut merged: Option<Value> = None;
    for m in methods {
        let v = match m {
            Method::Merge | Method::Squash => {
                let v = match &merged {
                    Some(v) => v.clone(),
                    None => {
                        let v = match run(&g, ours, theirs, &opts(Method::Merge)) {
                            Ok(out) => state(out),
                            Err(e) => return too_far(e),
                        };
                        merged = Some(v.clone());
                        v
                    }
                };
                // A squash never fast-forwards: it makes a commit with the head's tree.
                if m == Method::Squash && v["state"] == "fast-forward" { json!({"state": "clean", "conflicts": [], "conflictsTotal": 0}) } else { v }
            }
            // Past REBASE_LIMIT only the rebase is unavailable; merge and squash still answer.
            Method::Rebase => match run(&g, ours, theirs, &opts(Method::Rebase)) {
                Ok(out) => state(out),
                Err(e) if e.downcast_ref::<super::merge::TooManyToRebase>().is_some() => {
                    json!({"state": "unavailable", "conflicts": [], "conflictsTotal": 0, "reason": e.to_string()})
                }
                Err(e) => return too_far(e),
            },
        };
        res.insert(m.as_str().into(), v);
    }
    if let Some(v) = owners {
        res.insert("owners".into(), v);
    }
    if let Some(v) = paths {
        res.insert("paths".into(), v);
    }
    if let Some(v) = size {
        res.insert("size".into(), v);
    }
    Ok(Out::Json(200, Value::Object(res)))
}

/// `{base?, head, mergeBase?, comments: [{path, line, side?}]}` → `[{diffHunk, position} | null]`:
/// GitHub's diff_hunk and position for each comment on the diff base..head (null: line not in the
/// diff). With `mergeBase: true`, the diff starts at merge-base(base, head) instead, as a pull
/// request's diff does.
pub(crate) fn hunks(g: &gix::Repository, o: &Value) -> Res<Out> {
    use super::review::{Side, hunk};
    let head = oid(o, "head")?;
    let mut base = if o.get("base").is_some_and(|b| !b.is_null()) { Some(oid(o, "base")?) } else { None };
    if let (Some(b), Some(true)) = (base, o.get("mergeBase").and_then(Value::as_bool)) {
        base = match super::code::merge_base(g, b, head) {
            Ok(mb) => mb,
            Err(v) => return Ok(Out::Json(422, v)),
        };
    }
    let comments = o.get("comments").and_then(Value::as_array).ok_or("comments required")?;
    if comments.len() > 300 {
        return Err("at most 300 comments".into());
    }
    let mut out = Vec::with_capacity(comments.len());
    for c in comments {
        let path = c.get("path").and_then(Value::as_str).ok_or("path required")?.trim_matches('/');
        let line = c.get("line").and_then(Value::as_u64).ok_or("line required")? as u32;
        let side = Side::parse(c.get("side").and_then(Value::as_str))?;
        out.push(match hunk(g, base, head, path, line, side)? {
            Some((h, p)) => json!({"diffHunk": h, "position": p}),
            None => Value::Null,
        });
    }
    Ok(Out::Json(200, Value::Array(out)))
}

/// `{key, head, edits: [{path, startLine, endLine, replacement, expected?, expectedAt?}], message?, name, email,
/// coAuthors?: [{name, email}]}` → `{oid, pack}`, or `{error: "conflict", path, reason}` (409) when a
/// suggestion no longer applies to the head. One commit on head; author and committer: name/email.
/// `expectedAt` (a commit): the lines the suggestion was written against are taken from there, so
/// a suggestion made on an older head applies only if those lines are unchanged.
fn suggest(cfg: &Cfg, repo: &str, g: gix::Repository, o: &Value) -> Res<Out> {
    use super::review::{Applied, Edit, Who, apply};
    let head = oid(o, "head")?;
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    let edits = o.get("edits").and_then(Value::as_array).ok_or("edits required")?;
    if edits.is_empty() || edits.len() > 100 {
        return Err("1 to 100 edits".into());
    }
    let edits = edits
        .iter()
        .map(|e| {
            let n = |k: &str| e.get(k).and_then(Value::as_u64).map(|n| n as usize).ok_or_else(|| format!("{k} required"));
            let start = n("startLine")?;
            let end = e.get("endLine").and_then(Value::as_u64).map(|n| n as usize).unwrap_or(start);
            let path = s(e, "path").ok_or("path required")?.trim_matches('/').to_owned();
            let expected = match e.get("expectedAt").and_then(Value::as_str) {
                None => s(e, "expected"),
                Some(at) => match super::review::lines_at(&g, ObjectId::from_hex(at.as_bytes())?, &path, start, end)? {
                    Some(t) => Some(t),
                    None => return Ok(Err((path, "the suggested lines are not in the commit it was made on".to_owned()))),
                },
            };
            let replacement = s(e, "replacement").ok_or("replacement required")?;
            Ok(Ok(Edit { path, start, end, replacement, expected }))
        })
        .collect::<Res<Vec<Result<Edit, (String, String)>>>>()?;
    let edits = match edits.into_iter().collect::<Result<Vec<Edit>, _>>() {
        Ok(e) => e,
        Err((path, reason)) => return Ok(Out::Json(409, json!({"error": "conflict", "path": path, "reason": reason}))),
    };
    let by = Who { name: s(o, "name").unwrap_or("githost".into()), email: s(o, "email").unwrap_or("githost@githost".into()) };
    let co: Vec<Who> = o
        .get("coAuthors")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|c| Some(Who { name: s(c, "name")?, email: s(c, "email")? })).collect())
        .unwrap_or_default();
    let message = s(o, "message").unwrap_or("Apply suggestions from code review".into());
    let now = new_commit_time(o)?;
    match apply(&g, head, &edits, &message, &by, &co, now)? {
        Applied::Conflict { path, reason } => Ok(Out::Json(409, json!({"error": "conflict", "path": path, "reason": reason}))),
        Applied::Commit(c) => {
            let pack = store_pack(cfg, repo, &g, o, &[c], &[head])?;
            let mut v = json!({"oid": c.to_string(), "pack": pack});
            // Push hooks on the head branch's move (the gateway judges it before it lands).
            merge_hooks(&g, o, head, c, &mut v);
            Ok(Out::Json(200, v))
        }
    }
}

#[cfg(test)]
mod open_tests {
    use super::*;

    /// Many first opens of one new repository at once (the gateway's parallel engine reads of a
    /// fresh repo) all succeed: none reads a HEAD or config another is still writing.
    #[test]
    fn concurrent_first_opens_never_see_a_partial_head() {
        let root = std::env::temp_dir().join(format!("githost-open-race-{}", crate::unique_id()));
        let cfg = std::sync::Arc::new(Cfg { data: root.join("data"), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP });
        for round in 0..300 {
            let repo = format!("race{round}");
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
            let threads: Vec<_> = (0..16)
                .map(|_| {
                    let (cfg, repo, barrier) = (cfg.clone(), repo.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        // Read HEAD as the request did (open alone doesn't).
                        open(&cfg.data.join(&repo)).map_err(|e| e.to_string()).and_then(|g| g.head_name().map(|_| ()).map_err(|e| e.to_string()))
                    })
                })
                .collect();
            for t in threads {
                t.join().unwrap().unwrap_or_else(|e| panic!("round {round}: {e}"));
            }
            let dir = cfg.data.join(&repo);
            assert_eq!(std::fs::read_to_string(dir.join("HEAD")).unwrap(), "ref: refs/heads/main\n");
            assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with('.')), "temp files left");
        }
        std::fs::remove_dir_all(&root).ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command, Stdio};

    /// Past REBASE_LIMIT, only the rebase is unavailable: merge and squash still answer.
    /// GitHub's `patch`: a new file from nothing, one line without its count, carriage returns kept.
    #[test]
    fn patch_headers_as_git_writes_them() {
        let patch = |old: &str, new: &str| super::file_diff("a".into(), None, "modified", old.as_bytes(), new.as_bytes(), Whitespace::Shown)["patch"].clone();
        assert_eq!(patch("", "x\n"), "@@ -0,0 +1 @@\n+x\n");
        assert_eq!(patch("x\n", ""), "@@ -1 +0,0 @@\n-x\n");
        assert_eq!(patch("x\r\n", "y\r\n"), "@@ -1 +1 @@\n-x\r\n+y\r\n");
    }

    #[test]
    fn mergeability_past_the_rebase_cap_reports_rebase_alone_unavailable() {
        let r = crate::merge::tests::Repo::new("rebase-cap");
        let base = r.commit("a.txt", "base\n", "base");
        // REBASE_LIMIT + 1 commits on a branch, in one fast-import (a process per commit is slow).
        let n = crate::merge::REBASE_LIMIT + 1;
        let mut stream = String::new();
        for i in 0..n {
            stream.push_str(&format!(
                "commit refs/heads/long\ncommitter alice <alice@example> {} +0000\ndata 2\nc\n",
                1_700_000_000 + i
            ));
            if i == 0 {
                stream.push_str(&format!("from {base}\n"));
            }
            let body = format!("{i}\n");
            stream.push_str(&format!("M 100644 inline b.txt\ndata {}\n{body}\n", body.len()));
        }
        let mut child = Command::new("git")
            .args(["fast-import", "--quiet"])
            .current_dir(&r.dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(stream.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
        let head = ObjectId::from_hex(r.git(&["rev-parse", "long"]).as_bytes()).unwrap();
        // The base moves on too, so nothing fast-forwards and a rebase would replay every commit.
        let ours = r.commit("c.txt", "main\n", "main moves");
        let Out::Json(status, v) =
            mergeability(r.open(), &json!({"ours": ours.to_string(), "theirs": head.to_string()}), None).unwrap()
        else {
            panic!("mergeability answers JSON");
        };
        assert_eq!(status, 200);
        assert_eq!(v["merge"]["state"], "clean");
        assert_eq!(v["squash"]["state"], "clean");
        assert_eq!(v["rebase"]["state"], "unavailable");
        assert!(v["rebase"]["reason"].as_str().unwrap_or("").contains("commits to rebase"));
    }
}

/// Push hooks for the host's own commits (the gateway's write routes: Repo.commitFiles, merges):
/// the change lists receive-pack computes in its check (pushhooks.rs), for refs the host is about
/// to move. Body: `{packs, spec?, commands: [[ref, old, new]], head?: [ref, tip]}`, where `spec` is
/// the `x-githost-hooks` value and `head` the default branch (what a new branch is compared
/// against, and whose `.githost/` change registers hooks). Answers `pushhooks::Answer`.
pub fn push_hooks(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commands: Vec<(String, String, String)> = serde_json::from_value(o.get("commands").cloned().unwrap_or(Value::Null))?;
    Ok(match hooks_answer(&g.objects, o, &commands) {
        Ok(a) => Out::Json(200, serde_json::to_value(&a)?),
        Err((status, e)) => Out::Json(status, json!({"error": e})),
    })
}

/// `o`'s `spec` and `head` (as push_hooks takes them) applied to `commands`: what judge() reads.
fn hooks_answer(db: impl super::pushhooks::Db, o: &Value, commands: &[(String, String, String)]) -> Result<super::pushhooks::Answer, (u16, String)> {
    use super::pushhooks as ph;
    let spec = match o.get("spec").and_then(Value::as_str).map(ph::Spec::parse) {
        None => None,
        Some(Ok(s)) => Some(s),
        Some(Err(e)) => return Err((400, e)),
    };
    if commands.len() > ph::REFS {
        return Err((422, format!("at most {} refs", ph::REFS)));
    }
    let head_name = o.get("head").and_then(|h| h.get(0)).and_then(Value::as_str);
    let head_tip = o.get("head").and_then(|h| h.get(1)).and_then(Value::as_str).and_then(|t| ObjectId::from_hex(t.as_bytes()).ok());
    let mut a = ph::Answer::default();
    if let Some(spec) = spec {
        let w = ph::wants(commands, head_name.zip(head_tip));
        let n = spec.m.len() as u16;
        let names: Vec<String> = w.iter().map(|w| w.name.clone()).collect();
        // As in receive: a fault refuses nothing by itself; the gateway fails closed on a cut.
        a.refs = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ph::changes(db, &spec, w)))
            .unwrap_or_else(|_| names.into_iter().map(|name| ph::RefChanges { name, changes: Vec::new(), cut: (0..n).collect() }).collect());
    }
    if let Some((name, old, new)) = super::default_update(commands, head_name) {
        a.githost = ph::githost(db, &name, old, new);
    }
    Ok(a)
}

#[cfg(test)]
mod carry_tests {
    use super::*;
    use crate::merge::tests::Repo;

    /// A fork's pull merged into its base: the base doesn't hold the head's objects, so the merge's
    /// pack carries them (`carry`): a squash's and a fast-forward's as much as a merge's. Past the
    /// class's object limit it's a 422 before anything is stored, so a fork that rewrote everything
    /// can't make one call unbounded.
    #[test]
    fn a_carrying_merge_stores_the_heads_objects_and_refuses_past_the_limit() {
        let src = Repo::new("carry");
        let ours = src.commit("base.txt", "the base\n", "base");
        src.git(&["checkout", "-q", "-b", "side"]);
        src.commit("head.txt", "the head's own file\n", "head");
        let theirs = src.head();
        // The engine's copy: every object in one pack, under the repository's objects.
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: src.dir.join("engine"), ..crate::upload_tests::cfg(&url) };
        let repo = "fork1";
        let pack = super::super::objects_dir(&cfg, repo).join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        src.git(&["pack-objects", "-q", "--all", "--delta-base-offset", pack.join("pack").to_str().unwrap()]);
        let uploads = || seen.lock().unwrap().iter().filter(|c| c.0 == "PUT" || c.0 == "POST").count();
        let mut n = 0;
        let mut ask = |method: &str, carry: bool, dry: bool, max: Option<u64>| -> (u16, Value) {
            n += 1;
            let o = json!({"key": format!("{repo}/{n}-merge.pack"), "ours": ours.to_string(), "theirs": theirs.to_string(), "method": method, "dryRun": dry, "carry": carry, "now": 1_700_000_000});
            match merge(&cfg, repo, open(&cfg.data.join(repo)).unwrap(), &o, max).unwrap() {
                Out::Json(s, v) => (s, v),
                _ => panic!("not JSON"),
            }
        };
        // The objects of the packs stored since the last look: the indexes added under the repository.
        let mut known = std::collections::HashSet::new();
        let mut stored = || -> Vec<String> {
            let mut ids = Vec::new();
            for p in std::fs::read_dir(&pack).unwrap().flatten().map(|e| e.path()) {
                if p.extension().is_some_and(|x| x == "idx") && known.insert(p.clone()) {
                    let listing = src.git(&["verify-pack", "-v", p.to_str().unwrap()]);
                    ids.extend(listing.lines().filter_map(|l| l.split(' ').next().filter(|id| id.len() == 40)).map(str::to_owned));
                }
            }
            ids
        };
        stored();
        let theirs_id = theirs.to_string();
        let head_blob = src.git(&["rev-parse", "side:head.txt"]).trim().to_owned();
        // A squash's pack has the head's tree and file but not its commit, which carry adds.
        let (_, plain) = ask("squash", false, false, None);
        let plain_ids = stored();
        assert!(plain_ids.contains(&head_blob) && !plain_ids.contains(&theirs_id), "{plain}");
        let (_, carried) = ask("squash", true, false, None);
        let carried_ids = stored();
        assert!(carried_ids.contains(&theirs_id), "{carried}");
        assert_eq!(carried["pack"]["objects"].as_u64(), Some(carried_ids.len() as u64), "the answer counts the carried objects");
        assert_eq!(carried_ids.len(), plain_ids.len() + 1, "{carried}");
        // A fast-forward writes no pack, but with carry the head's own objects.
        let (_, ff) = ask("merge", false, false, None);
        assert_eq!((ff["method"].as_str(), ff.get("pack")), (Some("fast-forward"), None));
        assert!(stored().is_empty());
        let (_, ff) = ask("merge", true, false, None);
        let ff_ids = stored();
        assert_eq!(ff["method"].as_str(), Some("fast-forward"), "{ff}");
        assert!(ff_ids.contains(&theirs_id) && ff_ids.contains(&head_blob), "{ff}");
        // Past the limit: a 422 naming it and the count, and nothing stored.
        let before = uploads();
        let (status, refused) = ask("squash", true, false, Some(1));
        assert_eq!((status, refused["cap"].as_str(), refused["limit"].as_u64()), (422, Some("objects"), Some(1)), "{refused}");
        let count = refused["objects"].as_u64().unwrap();
        assert!(count > 1, "{refused}");
        assert_eq!(ask("squash", true, false, Some(count - 1)).0, 422);
        assert_eq!((uploads(), stored().len()), (before, 0), "nothing stored");
        // A dry run answers as the merge would, so the pull page never offers a merge that refuses.
        assert_eq!(ask("squash", true, true, Some(count - 1)).0, 422);
        assert_eq!(ask("squash", true, true, Some(count)).0, 200);
        // Within it, the merge goes ahead.
        assert_eq!(ask("squash", true, false, Some(count)).0, 200);
        // Mergeability, which the pull page asks before it offers Merge, answers the same.
        let able = |carry: bool, max: u64| -> (u16, Value) {
            let o = json!({"ours": ours.to_string(), "theirs": theirs.to_string(), "methods": ["squash"], "carry": carry});
            match mergeability(open(&cfg.data.join(repo)).unwrap(), &o, Some(max)).unwrap() {
                Out::Json(s, v) => (s, v),
                _ => panic!("not JSON"),
            }
        };
        let (status, v) = able(true, count - 1);
        assert_eq!((status, v["cap"].as_str(), v["objects"].as_u64()), (422, Some("objects"), Some(count)), "{v}");
        assert_eq!(able(true, count).0, 200);
        assert_eq!(able(false, 1).0, 200, "only a carrying pull is capped");
    }

    /// githost's own tokens in what the engine makes: a suggestion's line or a blob made
    /// over the API holding one, or a merge whose message does, is refused with its account and hash (never
    /// its text) and stores nothing. What a merge stores is only what it makes: a head's own objects were
    /// looked through when they were pushed (receive), so a clean merge of them stores. Clean, each is stored.
    #[test]
    fn a_merge_a_suggestion_or_a_make_holding_a_token_is_refused_and_stores_nothing() {
        // Made up: the shape of a token, no real one.
        let token = format!("ghp_{}.1.101", "A".repeat(43));
        let src = Repo::new("tokens-made");
        src.commit("a.txt", "1\n", "base");
        src.git(&["checkout", "-q", "-b", "side"]);
        let theirs = src.commit("b.txt", "2\n", "side");
        src.git(&["checkout", "-q", "main"]);
        let ours = src.commit("c.txt", "3\n", "main");
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: src.dir.join("engine"), ..crate::upload_tests::cfg(&url) };
        let repo = "tokensmade1";
        let pack = super::super::objects_dir(&cfg, repo).join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        src.git(&["pack-objects", "-q", "--all", pack.join("pack").to_str().unwrap()]);
        let sent = |key: &str| seen.lock().unwrap().iter().any(|(_, path, _)| path.contains(key));
        let left = || std::fs::read_dir(cfg.data.join("tmp")).map(|d| d.count()).unwrap_or(0);
        let g = || open(&cfg.data.join(repo)).unwrap();
        let json_of = |out: Out| match out {
            Out::Json(s, v) => (s, v),
            _ => panic!("not JSON"),
        };
        let hash = super::super::leaked::hash(token.as_bytes());
        let refused = |v: &Value| {
            assert_eq!((v["tokens"][0]["account"].as_u64(), v["tokens"][0]["hash"].as_str()), (Some(101), Some(hash.as_str())), "{v}");
            assert!(!v.to_string().contains(&token), "never the token: {v}");
        };

        let o = json!({"key": format!("{repo}/1-suggest.pack"), "head": ours.to_string(), "now": 1_700_000_000, "name": "t", "email": "t@t.invalid",
            "edits": [{"path": "c.txt", "startLine": 1, "replacement": format!("TOKEN={token}")}]});
        let (status, v) = json_of(refused_for_tokens(suggest(&cfg, repo, g(), &o)).unwrap());
        assert_eq!((status, v["tokens"][0]["path"].as_str()), (422, Some("c.txt")), "{v}");
        refused(&v);
        assert!(!sent("1-suggest.pack"));
        assert_eq!(left(), 0, "nor stays on disk, the refused pack or its scan's index");

        let made = |key: &str, content: &str| {
            let o = json!({"write": repo, "key": format!("{repo}/{key}"), "object": {"kind": "blob", "content": content, "encoding": "utf-8"}});
            json_of(refused_for_tokens(super::super::make::make(&cfg, repo, &g(), None, None, &o)).unwrap())
        };
        let (status, v) = made("2-make.pack", &format!("{token}\n"));
        assert_eq!(status, 422, "{v}");
        refused(&v);
        assert!(!sent("2-make.pack"));
        let (status, v) = made("3-make.pack", "nothing here\n");
        assert_eq!(status, 200, "{v}");
        assert!(sent("3-make.pack"));

        let merge_with = |key: &str, message: &str| {
            let o = json!({"key": format!("{repo}/{key}"), "ours": ours.to_string(), "theirs": theirs.to_string(), "method": "merge",
                "now": 1_700_000_000, "message": message});
            json_of(refused_for_tokens(merge(&cfg, repo, g(), &o, None)).unwrap())
        };
        let (status, v) = merge_with("4-merge.pack", &format!("Merge side\n\nTOKEN={token}"));
        assert_eq!((status, v["tokens"][0]["path"].as_str()), (422, None), "{v}");
        assert!(v["tokens"][0]["commit"].is_string(), "the merge's own commit: {v}");
        refused(&v);
        assert!(!sent("4-merge.pack"));
        assert_eq!(left(), 0);
        let (status, v) = merge_with("5-merge.pack", "Merge side");
        assert_eq!(status, 200, "{v}");
        assert!(sent("5-merge.pack"));
    }
}
