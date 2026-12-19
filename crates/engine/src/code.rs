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

use super::api::{self, MAX_TREE, Out};
use super::linediff::Whitespace;
use super::readable::{self, Judge, Readable};
use super::{Cfg, Res, View, by_range, highlight, markdown};

/// Most commits one history request walks before returning a continuation.
const MAX_SCAN: usize = 20_000;
/// Most files a compare or commit returns (GitHub: 300).
const MAX_FILES: usize = 300;
/// Most commits a compare page lists (GitHub: 250).
const MAX_COMPARE_COMMITS: usize = 250;
/// Most commits a compare counts in each direction; past it, counts are lower bounds.
const MAX_COUNT: usize = 100_000;
/// Compare's caps on the walks behind it (merge base, ahead and behind counts).
const COMPARE_TIME: std::time::Duration = std::time::Duration::from_secs(10);
const COMPARE_COMMITS: usize = 300_000;
/// Files larger than this come back without inline content (GitHub's contents API: 1 MB).
pub(crate) const INLINE: u64 = 1 << 20;
/// Largest blob `object` returns (GitHub's git blobs API: 100 MB; past it, 403 `too_large`).
/// The gateway streams the answer through, so this bounds the engine, not the Worker.
pub(crate) const MAX_BLOB: u64 = 100 << 20;
/// Largest file blame reads (GitHub's: 1 MB), sized from the object's header before any walk.
const MAX_BLAME_BYTES: u64 = 1 << 20;
/// An archive's caps, checked from the tree's object headers before it is built: past either,
/// 413 and nothing written. The check stops at the first cap, so its own work is bounded too.
const MAX_ARCHIVE_ENTRIES: usize = 100_000;
const MAX_ARCHIVE_BYTES: u64 = 1 << 30;
/// How long a cached archive's marker is trusted. Must stay under the R2 lifecycle rule that
/// expires `tmp/` (docs/selfhost/deploy.md: 1 day); the gateway rebuilds (`force`) if the object is gone.
const ARCHIVE_TTL: std::time::Duration = std::time::Duration::from_secs(12 * 3600);

/// Repository names: `name`, or `owner/name` once namespaces land.
pub fn valid_repo(name: &str) -> bool {
    let mut parts = name.split('/');
    let (a, b, rest) = (parts.next(), parts.next(), parts.next());
    rest.is_none() && a.is_some_and(super::valid_repo) && b.is_none_or(super::valid_repo)
}

pub fn handle(cfg: &Cfg, action: &str, body: &[u8], max_objects: Option<u64>) -> Out {
    // Whether the view was the visible packs alone, with hidden ones left out (`lazy`).
    let narrowed = std::cell::Cell::new(false);
    let run = |whole: bool| -> Res<Out> {
        let o: Value = serde_json::from_slice(body)?;
        let repo = o.get("repo").and_then(Value::as_str).unwrap_or("");
        if !valid_repo(repo) {
            return Ok(Out::Json(400, json!({"error": "invalid repo"})));
        }
        let packs: Vec<String> = match o.get("packs") {
            None | Some(Value::Null) => vec![],
            Some(v) => serde_json::from_value(v.clone())?,
        };
        let lazy: Vec<String> = match o.get("lazy") {
            None | Some(Value::Null) => vec![],
            Some(v) => serde_json::from_value(v.clone())?,
        };
        let view_of = || view_for(cfg, repo, action, &o, &packs, &lazy, whole, &narrowed);
        // Markdown text → sanitized HTML (release notes). The repository is read only to resolve
        // `shas` (commit id prefixes the caller found in the text, for autolinks).
        if action == "markdown" {
            let shas: Vec<&str> = o.get("shas").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).take(MAX_SHAS).collect();
            let mut commits = serde_json::Map::new();
            if !shas.is_empty() {
                let view = view_of()?;
                let g = api::open(view.dir())?;
                // A commit no read by id may be given links nowhere, as one that isn't stored.
                let judge = match Readable::of(&o)? {
                    Some(r) => Some(Judge::of(cfg, repo, &view, &r)?),
                    None => None,
                };
                for s in shas {
                    let full = (s.len() >= 7 && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                        .then(|| g.rev_parse_single(s).ok())
                        .flatten()
                        .and_then(|id| id.object().ok())
                        .filter(|obj| obj.kind == gix::object::Kind::Commit)
                        .filter(|obj| judge.as_ref().is_none_or(|j| j.holds(&obj.id)))
                        .map(|obj| Value::String(obj.id.to_string()));
                    commits.insert(s.to_string(), full.unwrap_or(Value::Null));
                }
            }
            // A conversation's references (`refs`: the repository, its issues and the accounts the
            // caller looked up) are linked in the renderer, with the commit ids resolved here.
            let refs = match o.get("refs") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let mut r: markdown::Refs = serde_json::from_value(v.clone()).map_err(|e| format!("refs: {e}"))?;
                    r.commits = commits.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
                    Some(r)
                }
            };
            let mut out = markdown_docs(&o, refs.as_ref());
            if !commits.is_empty() {
                out["commits"] = Value::Object(commits);
            }
            return Ok(Out::Json(200, out));
        }
        // A file at a commit on a cold cache: its few objects read by range, nothing filled
        // (by_range.rs). Every other read, and what that one leaves, fills. Cold is the visible
        // packs not all here (the lazy ones are never filled for a read that doesn't need them);
        // by range it reads every pack, lazy ones too, since a hidden one costs a few gets there.
        if by_range::ACTIONS.contains(&action)
            && !packs.iter().filter(|k| !lazy.contains(k)).all(|k| super::cached(cfg, repo, k))
            && let Some(out) = by_range::read(cfg, repo, action, &o, &packs)?
        {
            return Ok(out);
        }
        if action == PREFIX {
            let view = view_of()?;
            return commits_by_prefix(cfg, repo, &view, &o);
        }
        let view = view_of()?;
        // An id the caller named that nothing here reaches is answered as one never pushed
        // (readable.rs), before any action reads it.
        if let Some(r) = Readable::of(&o)?
            && let Some(id) = Judge::of(cfg, repo, &view, &r)?.refused(&r.ids)
        {
            return Ok(Out::Json(404, json!({"error": readable::absent(id)})));
        }
        let g = api::open(view.dir())?;
        let o = &o;
        if let Some(out) = at_another_kind(&g, action, o) {
            return Ok(out);
        }
        Ok(match action {
            "tree" => api::tree(&g, o)?,
            "blob" => api::blob(&g, o)?,
            "diff" => api::diff(cfg, &g, o)?,
            "commits" => Out::Json(200, api::commits(&g, o)?),
            "log" => match o.get("path").and_then(Value::as_str) {
                Some(_) => Out::Json(200, history(&g, o)?),
                None if o.get("cursor").is_some() => Out::Json(200, history(&g, o)?),
                None => api::log(&g, o)?,
            },
            "history" => Out::Json(200, history(&g, o)?),
            // The Code page's file list: each row's last commit, in one bounded walk.
            "tree-commits" => tree_commits(&g, o)?,
            "commit" => commit(cfg, &g, o)?,
            "contents" => contents(&g, o)?,
            // Several files at one commit in one call (a board column's rename reads its issues).
            "blobs" => blobs(&g, o)?,
            "object" => object(&g, o)?,
            "blame" => blame(cfg, repo, &g, o)?,
            "compare" => compare(cfg, &g, o)?,
            "archive" => archive(cfg, repo, &g, o)?,
            // A pull request as text (GET /pulls/:n as diff or patch), under the caps Repo's params fix.
            "rawdiff" => super::rawdiff::rawdiff(&g, o)?,
            // code-lead's syntax highlighting (highlight.rs; cached by blob).
            "highlight" => api::highlight(cfg, &g, o)?,
            "readme" => readme(&g, o)?,
            "branches" => Out::Json(200, branches(&g, o)?),
            // The record summary (record.rs), for the Repo DO after ref updates.
            "record" => Out::Json(200, super::record::record(&g, o)?),
            // CI's dispatch: a commit's workflow files, read here so the runner fetches nothing
            // for a push without any (LANDING #107).
            "workflows" => Out::Json(200, workflows(&g, o)?),
            // Repo's reads and its merge, which the gateway sent to /repos/:r/ (api.rs) and the port
            // sends here, as every other code action (EngineDomain's /code).
            "tags" => Out::Json(200, super::tags::tags(&g, o)?),
            "dirs" => super::mirror::dirs(&g, o)?,
            // A new line comment's diff hunk, stored with it (Repo's pulls aspect).
            "hunks" => api::hunks(&g, o)?,
            // Repo's own writes (commits, a fork's sync) judged by the repository's push hooks.
            "push-hooks" => api::push_hooks(&g, o)?,
            "mergeability" => api::mergeability(g, o, max_objects)?,
            // The overlap index's measure, a page of branches at a time (overlap.rs held_pairs; githost#95).
            "overlap-paths" => Out::Json(200, super::overlap::held_pairs(&g, o)?),
            // The actions that write (a merge, and git's objects made one at a time): only with the `write` EngineDomain passes on a push grant
            // (and on no read), and a key under it.
            "merge" | "make" => {
                let write = o.get("write").and_then(Value::as_str);
                let key = o.get("key").and_then(Value::as_str);
                if write != Some(repo) || !key.is_some_and(|k| super::valid_key(k, repo)) {
                    Out::Json(403, json!({"error": format!("a {action} writes only under a grant's own repository")}))
                } else if action == "make" {
                    // The packs a reader mayn't be given (make.rs): a view of the others fences them out.
                    let unreadable: Vec<String> = match o.get("unreadable") {
                        None | Some(Value::Null) => vec![],
                        Some(v) => serde_json::from_value(v.clone())?,
                    };
                    // In a fork, packs borrowed from a repository its writer can't read: fenced out too,
                    // but for what the fork's last scan reached (`reach`), its own history.
                    let lent: Vec<String> = match o.get("lent") {
                        None | Some(Value::Null) => vec![],
                        Some(v) => serde_json::from_value(v.clone())?,
                    };
                    let view_without = |out: &dyn Fn(&String) -> bool| -> Res<View> {
                        let others: Vec<String> = packs.iter().filter(|k| !out(k)).cloned().collect();
                        View::of(cfg, repo, &others)
                    };
                    let fenced = if unreadable.is_empty() && lent.is_empty() {
                        None
                    } else {
                        Some(view_without(&|k| unreadable.contains(k) || lent.contains(k))?)
                    };
                    let fence = fenced.as_ref().map(|v| api::open(v.dir())).transpose()?;
                    let reach = match o.get("reach").and_then(Value::as_str) {
                        Some(k) if !lent.is_empty() => Some(k.to_owned()),
                        _ => None,
                    };
                    let wider = match (&reach, &fenced) {
                        (Some(_), Some(_)) => Some(view_without(&|k| unreadable.contains(k))?),
                        _ => None,
                    };
                    let judge = match (&reach, &fenced) {
                        (Some(k), Some(v)) => Some(Judge::of(cfg, repo, v, &Readable { reach: Some(k.clone()), fresh: Vec::new(), ids: Vec::new() })?),
                        _ => None,
                    };
                    let wide = wider.as_ref().map(|v| api::open(v.dir())).transpose()?;
                    let lent_reach = match (&wide, &judge) {
                        (Some(w), Some(j)) => Some((w, j)),
                        _ => None,
                    };
                    api::refused_for_tokens(super::make::make(cfg, repo, &g, fence.as_ref(), lent_reach, o))?
                } else {
                    api::refused_for_tokens(api::merge(cfg, repo, g, o, max_objects))?
                }
            }
            // What a ref may be pointed at over the API (make.rs).
            "reach" => super::make::reach(&g, o)?,
            // The wiki's merge on save: one page's three-way text merge, by its blobs' ids (merge3.rs).
            "merge3" => super::merge3::action(&g, o)?,
            _ => Out::Json(404, json!({"error": "unknown action"})),
        })
    };
    MISSED.set(false);
    let first = run(false);
    let missed = MISSED.replace(false);
    let out = match first {
        // The backstop: by the hidden packs' rule (nothing visible depends on one) this never runs.
        // If it does, it's a bug to hear about, and the reader still gets an answer.
        Err(e) if narrowed.get() => {
            eprintln!("code {action}: failed on the visible packs alone ({e}); BUG: run again with the hidden ones");
            run(true)
        }
        // A walk that read a miss as an answer (`missed`) answered over too few packs just the same.
        Ok(_) if narrowed.get() && missed => {
            eprintln!("code {action}: a walk missed an object in the visible packs alone: run again with the hidden ones");
            run(true)
        }
        r => r,
    };
    match out {
        Ok(o) => o,
        Err(e) => Out::Json(500, json!({"error": e.to_string()})),
    }
}

thread_local! {
    /// Set when a read on this thread took a failed object read for an answer (a commit walk's
    /// error as "no merge base"), so `handle` runs a narrowed read again over every pack.
    static MISSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `r`'s value, or None for an error, noted as a miss (MISSED) where an error can't be passed on.
pub(crate) fn or_missed<T, E: std::fmt::Display>(what: &str, r: Result<T, E>) -> Option<T> {
    r.inspect_err(|e| {
        eprintln!("{what}: {e}");
        MISSED.set(true);
    })
    .ok()
}

/// The view a code read runs on. `lazy` are the listed packs set apart as hidden (repo's
/// `packsFor`): they hold only what no visible root reaches, and nothing visible ever comes to
/// depend on one unmarked. So a read whose named objects are all in the other packs reads only
/// those, and a cold engine never fills a hidden pack for it. A read that names an object they
/// lack, or names objects by prefix (markdown's commit links: a prefix unique among the visible
/// packs may not be among all), gets every pack, as do `whole` (the backstop) and every read when
/// nothing is lazy. `narrowed` says the view left the lazy packs out.
#[allow(clippy::too_many_arguments)]
fn view_for(cfg: &Cfg, repo: &str, action: &str, o: &Value, packs: &[String], lazy: &[String], whole: bool, narrowed: &std::cell::Cell<bool>) -> Res<View> {
    narrowed.set(false);
    if lazy.is_empty() {
        return View::of(cfg, repo, packs);
    }
    // `lazy` is a subset of `packs` (EngineDomain refuses one that isn't): `packs` is every pack.
    let all = || View::of(cfg, repo, packs);
    let prefixes = action == PREFIX || (action == "markdown" && o.get("shas").and_then(Value::as_array).is_some_and(|a| !a.is_empty()));
    if whole || prefixes {
        return all();
    }
    let visible: Vec<String> = packs.iter().filter(|k| !lazy.contains(k)).cloned().collect();
    let view = View::of(cfg, repo, &visible)?;
    let g = api::open(view.dir())?;
    let mut ids = Vec::new();
    named_ids(o, &mut ids);
    if let Some(id) = ids.iter().find(|id| !g.has_object(**id)) {
        eprintln!("code {repo} {action}: named {id}, not in the visible packs: {} hidden filled", lazy.len());
        drop(g);
        drop(view);
        return all();
    }
    narrowed.set(true);
    Ok(view)
}

/// The action that finds commits by an abbreviated id: Repo's, for a commit named by one that no
/// ref's tip has (code-ops.ts resolveRef), a page's `/commit/<short id>`.
pub(crate) const PREFIX: &str = "prefix";
/// Most commits a prefix answers: past one it's ambiguous, and these are the candidates git names.
const PREFIX_MAX: usize = 10;
/// Most prefixes one `prefix` call looks up (a compare names two).
const PREFIXES_MAX: usize = 10;
/// Most objects sharing a prefix whose kind is read, to tell its commits: the rest go unread.
pub(crate) const PREFIX_HEADERS: usize = 64;

/// For each of `prefixes` (7 to 39 hex digits, at most PREFIXES_MAX), the commits stored here that
/// start with it and that a read by id may be given (readable.rs: one nothing here reaches is as if
/// never pushed): `{commits: {prefix: [id, …]}}`. The filled packs' answer; a cold engine's is
/// by_range.rs `prefix`, from the indexes and a few ranged header reads.
fn commits_by_prefix(cfg: &Cfg, repo: &str, view: &View, o: &Value) -> Res<Out> {
    let g = api::open(view.dir())?;
    let judge = match Readable::of(o)? {
        Some(r) => Some(Judge::of(cfg, repo, view, &r)?),
        None => None,
    };
    prefix_answer(
        o,
        |prefix| {
            let mut found = HashSet::new();
            g.objects.lookup_prefix(prefix, Some(&mut found)).map_err(|e| format!("prefix: {e}"))?;
            Ok(found.into_iter().collect())
        },
        |id| Ok(g.try_find_header(*id)?.map(|h| h.kind())),
        |id| judge.as_ref().is_none_or(|j| j.holds(id)),
    )
}

/// The `prefix` action's answer, wherever the objects are read: `candidates` lists the ids that
/// start with a prefix (in any order, at least the first PREFIX_HEADERS of them), `kind` reads
/// one's kind (an error fails the answer: a candidate left out could make an ambiguous prefix look
/// unique), and `readable` says whether it may be read by its id. 400 for prefixes that aren't.
pub(crate) fn prefix_answer(
    o: &Value,
    candidates: impl Fn(gix::hash::Prefix) -> Res<Vec<ObjectId>>,
    kind: impl Fn(&ObjectId) -> Res<Option<gix::object::Kind>>,
    readable: impl Fn(&ObjectId) -> bool,
) -> Res<Out> {
    let asked: Vec<&str> = o.get("prefixes").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    if asked.is_empty() || asked.len() > PREFIXES_MAX {
        return Ok(Out::Json(400, json!({"error": format!("prefixes must name 1 to {PREFIXES_MAX} ids")})));
    }
    if let Some(bad) = asked.iter().find(|p| !(7..=39).contains(&p.len()) || !p.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Ok(Out::Json(400, json!({"error": format!("{bad}: a prefix is 7 to 39 hex digits")})));
    }
    let mut commits = serde_json::Map::new();
    for p in asked {
        let prefix = gix::hash::Prefix::from_hex(&p.to_ascii_lowercase()).map_err(|e| format!("prefix: {e}"))?;
        let found = commits_among(candidates(prefix)?, &kind, &readable)?;
        commits.insert(p.to_string(), json!(found));
    }
    Ok(Out::Json(200, json!({ "commits": commits })))
}

/// Of the ids that share a prefix, the commits `readable` keeps, sorted, at most PREFIX_MAX: one is
/// the commit, two or more are ambiguous, as git has it. Other objects that share the prefix don't
/// count, as git's commit-ish lookup doesn't count them. Objects ground onto one prefix are cheap
/// to push, so only the first PREFIX_HEADERS ids have their kind read.
fn commits_among(mut ids: Vec<ObjectId>, kind: impl Fn(&ObjectId) -> Res<Option<gix::object::Kind>>, readable: impl Fn(&ObjectId) -> bool) -> Res<Vec<String>> {
    ids.sort();
    ids.dedup();
    ids.truncate(PREFIX_HEADERS);
    let mut commits = Vec::new();
    // Readable first: it's a lookup, a kind may be gets.
    for id in ids.into_iter().filter(|id| readable(id)) {
        if kind(&id)? == Some(gix::object::Kind::Commit) {
            commits.push(id.to_string());
        }
    }
    commits.truncate(PREFIX_MAX);
    Ok(commits)
}

/// Every full object id a code body names, outside the fields that aren't the read's (its packs,
/// grants and write key). Actions take ids whole (`ObjectId::from_hex`), never by prefix.
fn named_ids(o: &Value, out: &mut Vec<ObjectId>) {
    const NOT_READ: [&str; 9] = ["packs", "lazy", "unreadable", "lent", "reach", "egress_grants", "write", "key", "repo"];
    match o {
        Value::String(s) if s.len() == 40 => {
            if let Ok(id) = ObjectId::from_hex(s.as_bytes()) {
                out.push(id);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| named_ids(v, out)),
        Value::Object(m) => m.iter().filter(|(k, _)| !NOT_READ.contains(&k.as_str())).for_each(|(_, v)| named_ids(v, out)),
        _ => {}
    }
}

/// The reads whose `commit` names the commit they read at.
const READS_AT_COMMIT: [&str; 11] = ["tree", "blob", "contents", "highlight", "readme", "blame", "archive", "tree-commits", "history", "log", "commit"];

/// A read at a commit the caller named by an id that's some other object here (a ref given as a
/// blob's, a tree's or a tag's id) is answered 404, as an id not here, never as the repository's
/// fault (500). None of these reads peels a tag (find_commit doesn't), so a tag's id failed them
/// already; `workflows`, which peels, isn't one of them. One header lookup; None when the read
/// goes on.
fn at_another_kind(g: &gix::Repository, action: &str, o: &Value) -> Option<Out> {
    if !READS_AT_COMMIT.contains(&action) {
        return None;
    }
    let id = ObjectId::from_hex(o.get("commit")?.as_str()?.as_bytes()).ok()?;
    let kind = g.find_header(id).ok()?.kind();
    // In the words of an id not here (Repo's code-missing.ts absent): naming the kind would say an
    // object with that id is stored, which a read by id must never tell (readable.rs).
    (kind != gix::object::Kind::Commit).then(|| {
        Out::Json(404, json!({"error": format!("no object {id} in this repository: it was never pushed here, or it's gone")}))
    })
}

/// Most branches one `branches` call reads (each one commit header); more are left out.
const MAX_BRANCHES: usize = 100_000;
/// Ahead/behind stop counting here (per side, per branch): a page of 100 branches walks at most
/// 2 × 100 × this many commits.
const MAX_BRANCH_COUNT: usize = 1_000;

/// `{base: oid|null, default: name|null, tips: [[name, oid]], page?, perPage?}` → `{total,
/// branches: [{name, oid, author, committedAt, ahead, behind, countsCapped, aheadCapped, behindCapped}]}`: the default
/// branch first, then the most recently committed, one page (≤ 100), with ahead/behind against
/// `base` (null without one) counted to MAX_BRANCH_COUNT.
fn branches(g: &gix::Repository, o: &Value) -> Res<Value> {
    let base = match o.get("base").and_then(Value::as_str) {
        Some(b) => Some(ObjectId::from_hex(b.as_bytes()).map_err(|e| format!("base: {e}"))?),
        None => None,
    };
    let default = o.get("default").and_then(Value::as_str);
    let per_page = u64_of(o, "perPage").unwrap_or(30).clamp(1, 100) as usize;
    let page = u64_of(o, "page").unwrap_or(1).max(1) as usize;
    let mut tips = Vec::new();
    for t in o.get("tips").and_then(Value::as_array).into_iter().flatten().take(MAX_BRANCHES) {
        let (Some(name), Some(oid)) = (t.get(0).and_then(Value::as_str), t.get(1).and_then(Value::as_str)) else { continue };
        let Ok(id) = ObjectId::from_hex(oid.as_bytes()) else { continue };
        let Ok(c) = g.find_commit(id) else { continue };
        tips.push((name.to_string(), id, commit_time(&c)));
    }
    tips.sort_by(|a, b| (Some(b.0.as_str()) == default).cmp(&(Some(a.0.as_str()) == default)).then(b.2.cmp(&a.2)).then(a.0.cmp(&b.0)));
    let count = |from: ObjectId, hide: ObjectId| -> Res<(usize, bool)> {
        let mut n = 0;
        for info in g.rev_walk([from]).with_hidden([hide]).all()? {
            info?;
            if n >= MAX_BRANCH_COUNT {
                return Ok((n, true));
            }
            n += 1;
        }
        Ok((n, false))
    };
    let mut out = Vec::new();
    for (name, id, at) in tips.iter().skip((page - 1) * per_page).take(per_page) {
        let c = g.find_commit(*id)?;
        let d = c.decode()?;
        let (ahead, behind, ac, bc) = match base {
            Some(b) if b != *id => {
                let (a, ac) = count(*id, b)?;
                let (be, bc) = count(b, *id)?;
                (json!(a), json!(be), ac, bc)
            }
            Some(_) => (json!(0), json!(0), false, false),
            None => (Value::Null, Value::Null, false, false),
        };
        out.push(json!({"name": name, "oid": id.to_string(), "author": api::sig(d.author()?), "committedAt": at * 1000,
            "ahead": ahead, "behind": behind, "countsCapped": ac || bc, "aheadCapped": ac, "behindCapped": bc}));
    }
    Ok(json!({"total": tips.len(), "page": page, "perPage": per_page, "branches": out}))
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
/// `{start: [oid], hide?: [oid], path?, limit?, skip?, cursor?, maxScan?}` → `{commits, next, scanned}`.
/// With `hide`, only commits those don't reach: what moving a branch from one to the other brought.
/// More of them than `maxScan` answers none, with `next` "" (no cursor goes on from it).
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
    // `hide`: only commits these don't reach, so a landing's own (old..new).
    let inside: Option<HashSet<ObjectId>> = match o.get("hide") {
        None | Some(Value::Null) => None,
        Some(_) => {
            let mut s = HashSet::new();
            for info in g.rev_walk(start.iter().copied()).with_hidden(api::oids(o, "hide")?).all()? {
                if s.len() >= max_scan {
                    return Ok(json!({"commits": [], "next": "", "scanned": s.len(), "skipped": skip}));
                }
                s.insert(info?.id);
            }
            Some(s)
        }
    };
    let walks = |id: &ObjectId| inside.as_ref().is_none_or(|s| s.contains(id));
    // Newest first; equal times leave in the order they were queued (git's commit_list_insert_by_date).
    let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
    let mut seq = 0u64;
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut entries: HashMap<ObjectId, EntryId> = HashMap::new();
    for id in start {
        if walks(&id) && seen.insert(id) {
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
            if walks(&p) && seen.insert(p) {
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

/// Most commits one tree-commits walk reads.
const TREE_COMMITS_SCAN: usize = 5_000;
/// Most rows one tree-commits answers for (a directory listing's page).
const TREE_COMMITS_NAMES: usize = 1_000;
/// Directory listings kept while walking, by tree id; past it the cache starts over.
const TREE_COMMITS_CACHE: usize = 512;

/// The Code page's file list: for each entry of the directory at `path` in `commit`, the last
/// commit that changed it, in one walk.
///
/// `{commit, path?, names?, maxScan?}` → `{entries: {name: oid}, commits: {oid: commit}, complete,
/// scanned, before}`. `names` limits the rows (a page of a long listing); without it, the first
/// TREE_COMMITS_NAMES entries. Each name follows git's default history simplification for its own
/// path (`git log -1 -- <dir>/<name>`): at a commit where its entry matches a parent's, only that
/// parent is followed, and a commit is its answer when the entry differs from every parent's. A
/// commit whose directory matches a parent's whole is passed over without reading its entries.
/// The walk reads commits newest first and stops at `maxScan` (at most TREE_COMMITS_SCAN): then
/// `complete` is false, the names it didn't reach are absent from `entries`, and `before` is the
/// newest commit time (ms) left unread, so each missing row's last change is older than it.
fn tree_commits(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let max_scan = u64_of(o, "maxScan").map_or(TREE_COMMITS_SCAN, |n| (n as usize).clamp(1, TREE_COMMITS_SCAN));
    let Some(tip) = api::tree_at(g, commit, &path)? else { return Ok(api::not_found("directory")) };
    let listed: Vec<Vec<u8>> = tip.decode()?.entries.iter().map(|e| e.filename.to_vec()).collect();
    let mut names: Vec<Vec<u8>> = match o.get("names").and_then(Value::as_array) {
        Some(a) => {
            let want: HashSet<&[u8]> = a.iter().filter_map(Value::as_str).map(str::as_bytes).collect();
            listed.into_iter().filter(|n| want.contains(n.as_slice())).collect()
        }
        None => listed,
    };
    let capped = names.len() > TREE_COMMITS_NAMES;
    names.truncate(TREE_COMMITS_NAMES);
    let wanted: HashSet<Vec<u8>> = names.iter().cloned().collect();

    // The directory's tree id at a commit (None: absent), and a listing's entries by name.
    let dir_at = |c: &gix::Commit<'_>| -> Res<Option<ObjectId>> {
        let root = c.tree()?;
        if path.is_empty() {
            return Ok(Some(root.id));
        }
        Ok(root.lookup_entry_by_path(&path)?.filter(|e| e.mode().is_tree()).map(|e| e.object_id()))
    };
    let mut listings: HashMap<ObjectId, std::rc::Rc<HashMap<Vec<u8>, EntryId>>> = HashMap::new();
    let mut listing = |id: Option<ObjectId>| -> Res<std::rc::Rc<HashMap<Vec<u8>, EntryId>>> {
        let Some(id) = id else { return Ok(Default::default()) };
        if let Some(l) = listings.get(&id) {
            return Ok(l.clone());
        }
        if listings.len() >= TREE_COMMITS_CACHE {
            listings.clear();
        }
        let t = g.find_tree(id)?;
        let l: HashMap<Vec<u8>, EntryId> = t
            .decode()?
            .entries
            .iter()
            .filter(|e| wanted.contains(e.filename.as_bytes()))
            .map(|e| (e.filename.to_vec(), Some((e.oid.to_owned(), e.mode.value()))))
            .collect();
        let l = std::rc::Rc::new(l);
        listings.insert(id, l.clone());
        Ok(l)
    };

    // Each queued commit carries the names whose history passes through it.
    let mut carried: HashMap<ObjectId, Vec<Vec<u8>>> = HashMap::new();
    let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
    let mut seq = 0u64;
    let mut dirs: HashMap<ObjectId, Option<ObjectId>> = HashMap::new();
    let tip_commit = g.find_commit(commit)?;
    queue.push((commit_time(&tip_commit), Reverse(seq), commit));
    carried.insert(commit, names.clone());
    let mut found: HashMap<Vec<u8>, ObjectId> = HashMap::new();
    let mut commits = serde_json::Map::new();
    let mut scanned = 0usize;
    while scanned < max_scan {
        let Some((_, _, id)) = queue.pop() else { break };
        let Some(here) = carried.remove(&id) else { continue };
        scanned += 1;
        let c = g.find_commit(id)?;
        let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
        let mine = match dirs.remove(&id) {
            Some(d) => d,
            None => dir_at(&c)?,
        };
        let mut parent_dirs = Vec::with_capacity(parents.len());
        for p in &parents {
            let d = match dirs.get(p) {
                Some(d) => *d,
                None => {
                    let d = dir_at(&g.find_commit(*p)?)?;
                    dirs.insert(*p, d);
                    d
                }
            };
            parent_dirs.push(d);
        }
        // Where each name goes: a parent it matches, or this commit, which changed it.
        let mut onward: Vec<(ObjectId, Vec<Vec<u8>>)> = Vec::new();
        let mut give = |p: ObjectId, n: Vec<u8>| match onward.iter_mut().find(|(q, _)| *q == p) {
            Some((_, v)) => v.push(n),
            None => onward.push((p, vec![n])),
        };
        let mut changed = Vec::new();
        if let Some(i) = parent_dirs.iter().position(|d| mine.is_some() && *d == mine) {
            for n in here {
                give(parents[i], n);
            }
        } else {
            let at = listing(mine)?;
            let theirs = parent_dirs.iter().map(|d| listing(*d)).collect::<Res<Vec<_>>>()?;
            for n in here {
                let e = at.get(&n).copied().flatten();
                match theirs.iter().position(|t| t.get(&n).copied().flatten() == e) {
                    Some(i) if e.is_some() => give(parents[i], n),
                    _ => changed.push(n),
                }
            }
        }
        if !changed.is_empty() {
            commits.insert(id.to_string(), api::commit_json(&c)?);
            for n in changed {
                found.insert(n, id);
            }
        }
        for (p, ns) in onward {
            match carried.get_mut(&p) {
                Some(v) => {
                    for n in ns {
                        if !v.contains(&n) {
                            v.push(n);
                        }
                    }
                }
                None => {
                    carried.insert(p, ns);
                    let pc = g.find_commit(p)?;
                    seq += 1;
                    queue.push((commit_time(&pc), Reverse(seq), p));
                }
            }
        }
    }
    let complete = !capped && found.len() == names.len();
    let before = if complete { Value::Null } else { queue.iter().map(|(t, _, _)| *t).max().map_or(Value::Null, |t| json!(t * 1000)) };
    let entries: serde_json::Map<String, Value> =
        names.iter().filter_map(|n| found.get(n).map(|id| (n.to_str_lossy().into_owned(), json!(id.to_string())))).collect();
    Ok(Out::Json(200, json!({"entries": entries, "commits": commits, "complete": complete, "scanned": scanned, "before": before})))
}

/// Highlighting for diff lines (`hl` in compare's files[]): blobs over the highlight cap aren't
/// highlighted, and at most HL_BUDGET bytes are highlighted afresh per response (a cold highlight
/// runs about 100 KB/s); tokens are cached on disk by blob and extension, and cached blobs are free.
pub(crate) struct DiffHl {
    cache: PathBuf,
    budget: usize,
    /// How long the response waits for what it highlights afresh (HL_WAIT).
    wait: std::time::Duration,
    /// The response went before its highlighting was done: the next one has more (`say_late`).
    late: bool,
    /// The threads it may highlight on, shared with every other response.
    slots: std::sync::Arc<HlSlots>,
}

const HL_BUDGET: usize = 512 * 1024;

impl DiffHl {
    pub(crate) fn new(cfg: &Cfg) -> Self {
        static SLOTS: std::sync::OnceLock<std::sync::Arc<HlSlots>> = std::sync::OnceLock::new();
        let slots = SLOTS.get_or_init(|| HlSlots::new(std::thread::available_parallelism().map_or(1, |p| p.get()))).clone();
        DiffHl::at(cfg.data.join("cache").join("hl-tokens"), HL_BUDGET, HL_WAIT, slots)
    }

    fn at(cache: PathBuf, budget: usize, wait: std::time::Duration, slots: std::sync::Arc<HlSlots>) -> Self {
        DiffHl { cache, budget, wait, late: false, slots }
    }

    /// Say in an answer that its highlighting wasn't done in time: `hlLate`. The Repo DO keeps a
    /// code answer for a day and must not keep this one (apps/repo code-cache.ts, which takes it
    /// out), or the page would stay as plain as its first view for as long.
    pub(crate) fn say_late(hl: Option<&DiffHl>, v: &mut Value) {
        if hl.is_some_and(|h| h.late) {
            v["hlLate"] = json!(true);
        }
    }

    /// Set `v["hl"]` (see [`patch_hl`]) for a file diff whose old side is `old` at `old_path` and
    /// new side `new` at `path`, when its patch has any highlighted line.
    pub(crate) fn annotate(&mut self, v: &mut Value, old_path: &str, path: &str, old: (&gix::oid, &[u8]), new: (&gix::oid, &[u8])) {
        let Some(patch) = v["patch"].as_str().map(str::to_owned) else { return };
        let ol = self.lines(old_path, old.0, old.1);
        let nl = self.lines(path, new.0, new.1);
        let x = patch_hl(&patch, ol.as_deref(), nl.as_deref());
        if !x.is_null() {
            v["hl"] = x;
        }
    }

    /// Highlight the blobs of `changes` (in order, within the budget) that aren't cached yet, behind
    /// the response, which waits for them at most `wait`; from then on its files read only the cache.
    /// Highlighting is slow (syntect, about 100 KB/s of one core) and the page is what a reader is
    /// waiting for, so it never runs in the response: what isn't done by then goes on into the cache,
    /// and where every slot is taken nothing starts. Either way the answer says it's late
    /// (`say_late`), isn't kept, and a later view has the colors. Highlighting in the response when
    /// the slots were taken made commits on githost.ai's one-core engine miss the 40 s deadline
    /// (githost/program#485).
    pub(crate) fn prewarm(&mut self, g: &gix::Repository, changes: &[&api::Changed]) {
        let mut todo = std::collections::VecDeque::new();
        let mut seen = std::collections::HashSet::new();
        for c in changes {
            for (path, (id, mode)) in [(c.from.as_deref().unwrap_or(&c.path), &c.old), (c.path.as_str(), &c.new)] {
                if id.is_null() || !mode.is_blob() || !seen.insert((*id, hl_ext(path))) || self.cached(path, id) {
                    continue;
                }
                let size = g.find_header(*id).map_or(usize::MAX, |h| usize::try_from(h.size()).unwrap_or(usize::MAX));
                if size == 0 || size > highlight::MAX_BYTES || size > self.budget {
                    continue;
                }
                let Ok(data) = api::blob_data(g, id, *mode) else { continue };
                self.budget -= size;
                todo.push_back((path.to_owned(), *id, data));
            }
        }
        if todo.is_empty() {
            return;
        }
        let n = todo.len();
        let workers = self.slots.take(HL_THREADS.min(n));
        self.budget = 0;
        if workers.is_empty() {
            self.late = true;
            return;
        }
        let todo = std::sync::Arc::new(std::sync::Mutex::new(todo));
        let (done, finished) = std::sync::mpsc::channel::<()>();
        for slot in workers {
            let (todo, done, cache) = (todo.clone(), done.clone(), self.cache.clone());
            std::thread::spawn(move || {
                // Given back however the thread ends: a highlight that panics on odd input would
                // otherwise hold it for the process's life.
                let _slot = slot;
                // Every page, push and fetch goes before it.
                super::search::lower_thread_priority();
                loop {
                    let next = todo.lock().unwrap_or_else(|e| e.into_inner()).pop_front();
                    let Some((path, id, data)) = next else { break };
                    hl_store(&cache, &path, &id, &data);
                    // Past HL_WAIT the response has gone and nobody hears this; the rest still
                    // goes into the cache.
                    done.send(()).ok();
                }
            });
        }
        drop(done);
        let deadline = std::time::Instant::now() + self.wait;
        for _ in 0..n {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if finished.recv_timeout(left).is_err() {
                eprintln!("code hl: {n} blobs to highlight, not all within {:?}: the rest go on into the cache", self.wait);
                self.late = true;
                return;
            }
        }
    }

    fn cached(&self, path: &str, id: &gix::oid) -> bool {
        hl_file(&self.cache, path, id).exists()
    }

    /// One blob's lines as `[[class, text], …]` (class "t-<kind>" or "" for plain), or None.
    fn lines(&mut self, path: &str, id: &gix::oid, data: &[u8]) -> Option<Vec<Value>> {
        if id.is_null() || data.is_empty() || data.len() > highlight::MAX_BYTES {
            return None;
        }
        let file = hl_file(&self.cache, path, id);
        if let Ok(v) = std::fs::read(&file).map_err(|_| ()).and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|_| ())) {
            return v.as_array().cloned();
        }
        if data.len() > self.budget {
            return None;
        }
        self.budget -= data.len();
        hl_store(&self.cache, path, id, data).as_array().cloned()
    }
}

/// Blobs highlighted at once for one response (`DiffHl::prewarm`).
const HL_THREADS: usize = 4;
/// The threads highlighting at once across the engine, for every response: at most one a core, since
/// more finish nothing sooner, and each keeps a blob and its tokens in memory.
struct HlSlots {
    free: std::sync::atomic::AtomicUsize,
}

impl HlSlots {
    fn new(most: usize) -> std::sync::Arc<Self> {
        std::sync::Arc::new(HlSlots { free: most.into() })
    }

    /// Up to `n` of them, as many as are free.
    fn take(self: &std::sync::Arc<Self>, n: usize) -> Vec<HlSlot> {
        use std::sync::atomic::Ordering::{AcqRel, Acquire};
        let free = self.free.fetch_update(AcqRel, Acquire, |f| Some(f - n.min(f))).unwrap_or(0);
        (0..n.min(free)).map(|_| HlSlot(self.clone())).collect()
    }
}

/// One of HlSlots, given back when it's dropped.
struct HlSlot(std::sync::Arc<HlSlots>);

impl Drop for HlSlot {
    fn drop(&mut self) {
        self.0.free.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }
}
/// How long a response waits for its highlighting (`DiffHl::prewarm`).
const HL_WAIT: std::time::Duration = std::time::Duration::from_millis(1_000);

fn hl_ext(path: &str) -> String {
    path.rsplit('/').next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.').collect()
}

/// Where a blob's tokens are cached, by blob and extension.
fn hl_file(cache: &std::path::Path, path: &str, id: &gix::oid) -> PathBuf {
    cache.join(format!("{id}-{}.json", hl_ext(path)))
}

/// Highlight `data` (the blob `id` at `path`) and cache its tokens → them (null: not highlighted).
fn hl_store(cache: &std::path::Path, path: &str, id: &gix::oid, data: &[u8]) -> Value {
    let v = match highlight::tokens(path, data) {
        Some((_, lines)) => Value::Array(
            lines
                .into_iter()
                .map(|l| Value::Array(l.into_iter().map(|(k, t)| json!([k.map(|k| format!("t-{k}")).unwrap_or_default(), t])).collect()))
                .collect(),
        ),
        None => Value::Null,
    };
    if std::fs::create_dir_all(cache).is_ok() {
        let tmp = cache.join(format!(".{}", super::unique_id()));
        if serde_json::to_vec(&v).ok().is_some_and(|b| std::fs::write(&tmp, b).is_ok()) {
            std::fs::rename(&tmp, hl_file(cache, path, id)).ok();
        }
    }
    v
}

/// `hl` for a file's patch: one entry per line of the patch (split on `\n`, without a final empty
/// line), `[[class, text], …]` for a context, added or removed line whose side was highlighted and
/// whose tokens spell the line exactly, else null (hunk headers, "\ No newline", plain).
fn patch_hl(patch: &str, old: Option<&[Value]>, new: Option<&[Value]>) -> Value {
    let (mut o, mut n) = (0usize, 0usize);
    let mut lines: Vec<&str> = patch.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let pick = |side: Option<&[Value]>, at: usize, text: &str| -> Value {
        let Some(t) = side.and_then(|s| at.checked_sub(1).and_then(|i| s.get(i))) else { return Value::Null };
        let spelled: String = t.as_array().map(|a| a.iter().filter_map(|x| x[1].as_str()).collect()).unwrap_or_default();
        if spelled == text { t.clone() } else { Value::Null }
    };
    let mut out = Vec::with_capacity(lines.len());
    for l in lines {
        if let Some(rest) = l.strip_prefix("@@ -") {
            let mut nums = rest.split(|c: char| !c.is_ascii_digit()).filter(|x| !x.is_empty());
            // "-a[,b] +c[,d]": a is the first old line, c the first new.
            let a: usize = nums.next().and_then(|x| x.parse().ok()).unwrap_or(0);
            let plus = rest.find('+').map(|i| &rest[i + 1..]).unwrap_or("");
            let c: usize = plus.split(|c: char| !c.is_ascii_digit()).next().and_then(|x| x.parse().ok()).unwrap_or(0);
            (o, n) = (a, c);
            out.push(Value::Null);
        } else if let Some(t) = l.strip_prefix('+') {
            out.push(pick(new, n, t));
            n += 1;
        } else if let Some(t) = l.strip_prefix('-') {
            out.push(pick(old, o, t));
            o += 1;
        } else if l.starts_with('\\') {
            out.push(Value::Null);
        } else {
            let t = l.get(1..).unwrap_or("");
            out.push(pick(new, n, t));
            o += 1;
            n += 1;
        }
    }
    if out.iter().all(Value::is_null) { Value::Null } else { Value::Array(out) }
}

/// The changed files between two trees, sorted by path: listed up to api::MAX_CHANGES, built for
/// the first MAX_FILES through one api::Budget (patches and `hl` only for the files it shows
/// inline; see api::budgeted). With `path`, only that file, through `Budget::one()` ("Load diff").
/// `{files, truncated, totalFiles, totalCapped, additions, deletions, statsPartial}`: `totalFiles`
/// counts the list (at least it, when `totalCapped`); the sums cover the files built, and
/// `statsPartial` says they don't cover the whole change.
pub(crate) fn changed_files(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId, path: Option<&str>, ws: Whitespace, mut hl: Option<&mut DiffHl>) -> Res<Value> {
    let (changes, more) = api::tree_changes(g, old, new, api::MAX_CHANGES, "copied")?;
    let total = changes.len();
    let (picked, mut budget): (Vec<&api::Changed>, _) = match path {
        Some(p) => (changes.iter().filter(|c| c.path == p).collect(), api::Budget::one()),
        None => (changes.iter().take(MAX_FILES).collect(), api::Budget::page()),
    };
    if let Some(h) = hl.as_deref_mut() {
        h.prewarm(g, &picked);
    }
    let files: Vec<Value> = picked.into_iter().map(|c| api::budgeted(g, c, &mut budget, ws, hl.as_deref_mut())).collect::<Res<_>>()?;
    let (add, del) = sums(&Value::Array(files.clone()));
    let unread = files.iter().any(|f| f["additions"].is_null());
    let partial = more || unread || (path.is_none() && total > MAX_FILES);
    Ok(json!({"files": files, "truncated": path.is_none() && total > MAX_FILES || more, "totalFiles": total, "totalCapped": more,
        "additions": add, "deletions": del, "statsPartial": partial}))
}

/// `{oid, hl?}` → the commit (as `commits`) with `files` against its first parent (or the empty
/// tree), capped like compare, and `stats`. `hl` (default false): each file's per-line
/// highlighting tokens, as compare's files[] carry them. `ignoreWhitespace` (default false): lines
/// that differ only in whitespace aren't changes (linediff.rs).
pub(crate) fn commit(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let Ok(c) = g.find_commit(id) else { return Ok(api::not_found("commit")) };
    let parent = match c.parent_ids().next() {
        Some(p) => Some(g.find_commit(p.detach())?.tree_id()?.detach()),
        None => None,
    };
    let mut v = api::commit_json(&c)?;
    let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| DiffHl::new(cfg));
    let f = changed_files(g, parent, c.tree_id()?.detach(), None, Whitespace::of(o), hl.as_mut())?;
    // Over the files built (the budget's), `partial` when that isn't all of them.
    let (add, del) = (f["additions"].as_u64().unwrap_or(0), f["deletions"].as_u64().unwrap_or(0));
    v["stats"] = json!({"additions": add, "deletions": del, "total": add + del, "partial": f["statsPartial"]});
    v["files"] = f["files"].clone();
    v["filesTruncated"] = f["truncated"].clone();
    v["totalFiles"] = f["totalFiles"].clone();
    v["totalFilesCapped"] = f["totalCapped"].clone();
    DiffHl::say_late(hl.as_ref(), &mut v);
    Ok(Out::Json(200, v))
}

fn sums(files: &Value) -> (u64, u64) {
    files.as_array().map_or((0, 0), |a| {
        a.iter().fold((0, 0), |(x, y), f| {
            (x + f["additions"].as_u64().unwrap_or(0), y + f["deletions"].as_u64().unwrap_or(0))
        })
    })
}

/// `{base, head, page?, perPage?, files?, path?}` → `{base, head, mergeBase, status, aheadBy,
/// behindBy, totalCommits, commits (oldest first, one page), files, filesTruncated, totalFiles,
/// totalFilesCapped, stats}`. `files` (default true) is computed on page 1 only, as GitHub does,
/// through one diff budget (see changed_files); `path` asks for that one file's diff.
fn compare(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    compare_capped(cfg, g, o, COMPARE_TIME, COMPARE_COMMITS)
}

/// merge-base(base, head), walking at most compare's caps (COMPARE_TIME, COMPARE_COMMITS): a pull
/// request's diff, hunks, raw diff and changed paths find their start with it. Past a cap, `Err`
/// holds compare's 422 body (timeout_json). None: no common ancestor.
pub(crate) fn merge_base(g: &gix::Repository, base: ObjectId, head: ObjectId) -> Result<Option<ObjectId>, Value> {
    merge_base_capped(g, base, head, COMPARE_TIME, COMPARE_COMMITS)
}

pub(crate) fn merge_base_capped(g: &gix::Repository, base: ObjectId, head: ObjectId, time: std::time::Duration, max_commits: usize) -> Result<Option<ObjectId>, Value> {
    let caps = Caps::new(g, time, max_commits);
    let mut graph = gix::revwalk::Graph::new(&caps, None);
    let found = gix::revision::plumbing::merge_base(base, &[head], &mut graph);
    let advice = "Its base and head are too far apart to diff: merge or rebase the head onto a newer base.";
    match caps.timeout(&format!("finding the merge base of {base} and {head}"), advice) {
        Some(v) => Err(v),
        // An error under the caps is an object the walk couldn't read, never "no common ancestor".
        None => Ok(or_missed(&format!("the merge base of {base} and {head}"), found).flatten().map(|b| *b.first())),
    }
}

/// Whether one of `tips` reaches `id` (or is it), walking at most compare's caps; past one, `Err`
/// holds the 422's body. They reach it exactly when it is its own merge base with them, as git's
/// in_merge_bases_many: the walk stops at commits older than `id`.
pub(crate) fn reached(g: &gix::Repository, id: ObjectId, tips: &[ObjectId]) -> Result<bool, Value> {
    if tips.contains(&id) {
        return Ok(true);
    }
    if tips.is_empty() {
        return Ok(false);
    }
    let caps = Caps::new(g, COMPARE_TIME, COMPARE_COMMITS);
    let mut graph = gix::revwalk::Graph::new(&caps, None);
    let found = gix::revision::plumbing::merge_base(id, tips, &mut graph);
    match caps.timeout(&format!("looking for {id} in the repository's history"), "Push it with git instead.") {
        Some(v) => Err(v),
        None => Ok(or_missed(&format!("looking for {id}"), found).flatten().map(|b| *b.first()) == Some(id)),
    }
}

/// A tree's own entries as GitHub's git/trees body, URLs under `api`.
pub(crate) fn shallow_tree(g: &gix::Repository, id: ObjectId, api: &str) -> Res<Vec<u8>> {
    git_tree(g, id, false, api, MAX_TREE, MAX_TREE_BYTES)
}

/// The commits `head` has and `base` lacks, walking at most compare's caps and counting to
/// MAX_COUNT. None past either: not known, rather than a number that's too small.
pub(crate) fn commits_ahead(g: &gix::Repository, base: ObjectId, head: ObjectId) -> Res<Option<usize>> {
    commits_ahead_capped(g, base, head, COMPARE_TIME, COMPARE_COMMITS)
}

fn commits_ahead_capped(g: &gix::Repository, base: ObjectId, head: ObjectId, time: std::time::Duration, max_commits: usize) -> Res<Option<usize>> {
    if base == head {
        return Ok(Some(0));
    }
    let caps = Caps::new(g, time, max_commits);
    let walk = (|| -> Res<Option<usize>> {
        let mut n = 0;
        for info in gix::traverse::commit::Simple::new([head], &caps).hide([base])? {
            info?;
            if n >= MAX_COUNT {
                return Ok(None);
            }
            n += 1;
        }
        Ok(Some(n))
    })();
    if caps.timeout("counting commits", "").is_some() { Ok(None) } else { walk }
}

fn compare_capped(cfg: &Cfg, g: &gix::Repository, o: &Value, time: std::time::Duration, max_commits: usize) -> Res<Out> {
    let base = api::oid(o, "base")?;
    let head = api::oid(o, "head")?;
    let per_page = u64_of(o, "perPage").unwrap_or(MAX_COMPARE_COMMITS as u64).clamp(1, MAX_COMPARE_COMMITS as u64) as usize;
    let page = u64_of(o, "page").unwrap_or(1).max(1) as usize;
    let want_files = o.get("files").and_then(Value::as_bool).unwrap_or(true) && page == 1;
    g.find_commit(base)?;
    let hc = g.find_commit(head)?;
    // The merge base and both counts read their commits through the caps: past either, a 422
    // "Timeout" (a 900k-commit compare took 8–26 s and +0.5 GB of engine uncapped).
    let caps = Caps::new(g, time, max_commits);
    let walks = (|| -> Res<_> {
        let mut graph = gix::revwalk::Graph::new(&caps, None);
        let mb = gix::revision::plumbing::merge_base(base, &[head], &mut graph)?.map(|b| *b.first());
        let walk = |from: ObjectId, hide: ObjectId| -> Res<(Vec<(i64, ObjectId)>, bool)> {
            let mut v = Vec::new();
            for info in gix::traverse::commit::Simple::new([from], &caps).hide([hide])? {
                let info = info?;
                if v.len() >= MAX_COUNT {
                    return Ok((v, true));
                }
                v.push((info.commit_time.unwrap_or(0), info.id));
            }
            Ok((v, false))
        };
        let ahead = if base == head { (vec![], false) } else { walk(head, base)? };
        let behind = if base == head { (vec![], false) } else { walk(base, head)? };
        Ok((mb, ahead, behind))
    })();
    let advice = "Compare commits closer together, or fewer of them: compare an older head with a newer base.";
    if let Some(v) = caps.timeout(&format!("comparing {base}...{head}"), advice) {
        return Ok(Out::Json(422, v));
    }
    let (mb, (mut ahead, ahead_capped), (behind, behind_capped)) = walks?;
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
        // `hl` (default false): per-line highlighting tokens for the UI's diffs; `ignoreWhitespace`
        // (default false): lines that differ only in whitespace aren't changes (linediff.rs).
        let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| DiffHl::new(cfg));
        let path = o.get("path").and_then(Value::as_str);
        let f = changed_files(g, from, hc.tree_id()?.detach(), path, Whitespace::of(o), hl.as_mut())?;
        v["files"] = f["files"].clone();
        v["filesTruncated"] = f["truncated"].clone();
        v["totalFiles"] = f["totalFiles"].clone();
        v["totalFilesCapped"] = f["totalCapped"].clone();
        v["stats"] = json!({"additions": f["additions"], "deletions": f["deletions"], "partial": f["statsPartial"]});
        DiffHl::say_late(hl.as_ref(), &mut v);
    }
    Ok(Out::Json(200, v))
}

fn entry_json(g: &gix::Repository, name: &str, path: &str, mode: gix::objs::tree::EntryMode, id: &gix::oid) -> Res<Value> {
    let size = if mode.is_blob() || mode.is_link() { Some(g.find_header(id)?.size()) } else { None };
    Ok(json!({"name": name, "path": path, "type": api::kind_str(mode), "mode": api::mode_str(mode),
        "oid": id.to_string(), "size": size}))
}

/// `{commit, path, limit?}` → one of
/// `{type: "dir", path, oid, entries, truncated, total}` (at most `limit` entries, default and
/// most `MAX_TREE`; `total` counts them all without reading the objects past the limit),
/// `{type: "file"|"symlink", path, oid, mode, size, content (base64, absent past 1 MiB),
/// target (symlinks)}`, `{type: "submodule", path, oid}`.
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
        let limit = o.get("limit").and_then(Value::as_u64).map_or(MAX_TREE, |n| (n as usize).min(MAX_TREE));
        let t = g.find_tree(id)?;
        let decoded = t.decode()?;
        let mut entries = Vec::new();
        for e in decoded.entries.iter().take(limit) {
            let n = e.filename.to_str_lossy().into_owned();
            let p = if path.is_empty() { n.clone() } else { format!("{path}/{n}") };
            entries.push(entry_json(g, &n, &p, e.mode, e.oid)?);
        }
        let total = decoded.entries.len();
        return Ok(Out::Json(200, json!({"type": "dir", "name": name, "path": path, "oid": id.to_string(), "entries": entries,
            "truncated": total > entries.len(), "total": total})));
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

/// Paths one `blobs` call reads, at most; asking more is a 422.
pub(crate) const MAX_BLOBS: usize = 100;
/// Bytes of one file `blobs` returns, and of all of them: a file past either comes back without text.
pub(crate) const MAX_BLOB_TEXT: usize = 256 * 1024;
pub(crate) const MAX_BLOBS_TEXT: usize = 4 << 20;

/// `{commit, paths}` → `{files: [{path, oid, text} | {path, oid: null}]}`: each path's file at the
/// commit, as text (lossy UTF-8), in the order asked; `oid: null` where there's no file. A file past
/// MAX_BLOB_TEXT, or past the total, has its oid and `text: null`. At most MAX_BLOBS paths.
fn blobs(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let paths: Vec<String> = o
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|p| p.trim_matches('/').to_owned()).collect())
        .unwrap_or_default();
    if paths.len() > MAX_BLOBS {
        return Ok(Out::Json(422, json!({"error": format!("at most {MAX_BLOBS} paths")})));
    }
    let root = g.find_commit(commit)?.tree()?;
    let mut total = 0usize;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let e = if path.is_empty() { None } else { root.lookup_entry_by_path(&path)? };
        let Some(e) = e.filter(|e| e.mode().is_blob()) else {
            files.push(json!({"path": path, "oid": null}));
            continue;
        };
        let id = e.object_id();
        let size = g.find_header(id)?.size() as usize;
        if size > MAX_BLOB_TEXT || total + size > MAX_BLOBS_TEXT {
            files.push(json!({"path": path, "oid": id.to_string(), "text": null}));
            continue;
        }
        total += size;
        let b = g.find_blob(id)?;
        files.push(json!({"path": path, "oid": id.to_string(), "text": b.data.to_str_lossy()}));
    }
    Ok(Out::Json(200, json!({ "files": files })))
}

/// Workflow files a commit carries, at most.
const MAX_WORKFLOWS: usize = 100;
/// Bytes of one workflow file, and of all of them, at most.
const MAX_WORKFLOW_BYTES: usize = 512 * 1024;
const MAX_WORKFLOWS_BYTES: usize = 4 << 20;

/// Changed paths an answer to `workflows` lists, at most: past it they're not known.
const MAX_CHANGED_PATHS: usize = 20_000;

/// `{commit, since?, fork_point?, changes?}` → `{files: [{path, content}], truncated, head, changed}`:
/// `.github/workflows/*.yml|*.yaml` at the commit (not subdirectories), sorted, as text. A file past
/// MAX_WORKFLOW_BYTES, or past the total, is left out and `truncated` set. A commit without the
/// directory has none.
///
/// `head` is the commit as GitHub's `github.event.head_commit` has it. `changed` is what the event
/// changed, for `paths:` filters, and is read only when some file says `paths` or `changes` asks: from `since`, or
/// with `fork_point` from where the commit left `since` (a pull request's), or from the first
/// parent without `since`. It's null when no file asks, and when it can't be known (`since` isn't
/// stored, or the change is past a cap), which passes every filter, as on GitHub.
fn workflows(g: &gix::Repository, o: &Value) -> Res<Value> {
    let id = api::oid(o, "commit")?;
    let commit = g.find_object(id)?.peel_to_commit()?;
    let tree = commit.tree()?;
    let mut files = Vec::new();
    let mut truncated = false;
    let mut asks = o["changes"].as_bool() == Some(true);
    let entry = tree.lookup_entry_by_path(".github/workflows")?;
    if let Some(e) = entry.filter(|e| e.mode().is_tree()) {
        let dir = g.find_tree(e.object_id())?;
        let mut total = 0;
        let mut names: Vec<(String, ObjectId)> = Vec::new();
        for e in dir.decode()?.entries.iter() {
            let n = e.filename.to_str_lossy().into_owned();
            if e.mode.is_blob() && (n.ends_with(".yml") || n.ends_with(".yaml")) {
                names.push((n, e.oid.to_owned()));
            }
        }
        names.sort();
        for (n, oid) in names {
            if files.len() >= MAX_WORKFLOWS {
                truncated = true;
                break;
            }
            // The size from the header first: a huge file is skipped without being loaded.
            let size = g.find_header(oid)?.size() as usize;
            if size > MAX_WORKFLOW_BYTES || total + size > MAX_WORKFLOWS_BYTES {
                truncated = true;
                continue;
            }
            let b = g.find_object(oid)?;
            total += b.data.len();
            asks = asks || memchr::memmem::find(&b.data, b"paths").is_some();
            files.push(json!({"path": format!(".github/workflows/{n}"), "content": String::from_utf8_lossy(&b.data)}));
        }
    }
    // `changed_of`: the commit whose change is counted, when it isn't the one the files are read at
    // (pull_request_target reads the default branch's tip, and counts its pull's head).
    let changed = match (asks, o["changed_of"].as_str()) {
        (false, _) => None,
        (true, None) => event_paths(g, &commit, o)?,
        (true, Some(of)) => match commit_named(g, of)? {
            Some(c) => event_paths(g, &c, o)?,
            None => None,
        },
    };
    Ok(json!({"files": files, "truncated": truncated, "head": head_commit(&commit)?, "changed": changed}))
}

/// A commit as GitHub's push event has it.
fn head_commit(c: &gix::Commit<'_>) -> Res<Value> {
    let d = c.decode()?;
    let who = |s: gix::actor::SignatureRef<'_>| json!({"name": s.name.to_str_lossy(), "email": s.email.to_str_lossy()});
    Ok(json!({
        "id": c.id.to_string(),
        "tree_id": d.tree().to_string(),
        "message": d.message.to_str_lossy(),
        "author": who(d.author()?),
        "committer": who(d.committer()?),
    }))
}

/// What `workflows` answers as `changed`.
fn event_paths(g: &gix::Repository, c: &gix::Commit<'_>, o: &Value) -> Res<Option<Vec<String>>> {
    let from = match o["since"].as_str() {
        Some(s) => {
            let Some(since) = commit_named(g, s)? else { return Ok(None) };
            if o["fork_point"].as_bool() == Some(true) {
                // Past compare's caps the change isn't known: None, as for a `since` not here.
                match merge_base(g, since.id, c.id) {
                    Ok(mb) => mb,
                    Err(_) => return Ok(None),
                }
            } else {
                Some(since.id)
            }
        }
        None => c.parent_ids().next().map(gix::Id::detach),
    };
    let paths = super::owners::paths_between(g, from, c.id, MAX_CHANGED_PATHS)?;
    Ok((paths.len() <= MAX_CHANGED_PATHS).then_some(paths))
}

/// The commit a request names by `hex`: None when it isn't a commit id here (the request named
/// it, so a code read has checked it against its packs already); a failed read is an error.
fn commit_named<'r>(g: &'r gix::Repository, hex: &str) -> Res<Option<gix::Commit<'r>>> {
    let Ok(id) = ObjectId::from_hex(hex.as_bytes()) else { return Ok(None) };
    match g.try_find_object(id)? {
        Some(obj) if obj.kind == gix::objs::Kind::Commit => Ok(Some(obj.into_commit())),
        _ => Ok(None),
    }
}

/// Most bytes of entries a git/trees answer holds before it says `truncated` (GitHub's: 7 MB).
pub(crate) const MAX_TREE_BYTES: usize = 7_000_000;

/// One git/trees entry as GitHub writes it, `{path, mode, type, sha, size?, url?}`. Byte for byte
/// what the gateway's `JSON.stringify` wrote before: the same key order, numbers and string escapes
/// (serde_json's escapes match JSON.stringify's for valid UTF-8, which `to_str_lossy` guarantees).
fn tree_entry_json(api: &str, path: &str, mode: gix::objs::tree::EntryMode, oid: &gix::oid, size: Option<u64>) -> Vec<u8> {
    let mut b = Vec::with_capacity(160 + api.len() + path.len());
    let s = |b: &mut Vec<u8>, v: &str| serde_json::to_writer(&mut *b, v).expect("string to a Vec");
    b.extend_from_slice(br#"{"path":"#);
    s(&mut b, path);
    let kind = api::kind_str(mode);
    write!(b, r#","mode":"{}","type":"{kind}","sha":"{oid}""#, api::mode_str(mode)).expect("write to a Vec");
    match kind {
        "blob" => {
            write!(b, r#","size":{},"url":"#, size.unwrap_or(0)).expect("write to a Vec");
            s(&mut b, &format!("{api}/git/blobs/{oid}"));
        }
        "tree" => {
            b.extend_from_slice(br#","url":"#);
            s(&mut b, &format!("{api}/git/trees/{oid}"));
        }
        _ => {}
    }
    b.push(b'}');
    b
}

/// GitHub's git/trees body for `tree`, written here so the gateway streams it through without
/// parsing. At most `max_entries` entries and `max_bytes` of them (GitHub's 100,000 and 7 MB);
/// past either it stops walking and says `truncated`, so neither the answer nor the work grows
/// with the tree. `api` is the repository's v3 base URL, `…/api/v3/repos/{o}/{r}`.
fn git_tree(g: &gix::Repository, tree: ObjectId, recursive: bool, api: &str, max_entries: usize, max_bytes: usize) -> Res<Vec<u8>> {
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut bytes = 0usize;
    let mut truncated = false;
    let mut stack = vec![(String::new(), tree)];
    'walk: while let Some((dir, tid)) = stack.pop() {
        let t = g.find_tree(tid)?;
        for e in t.decode()?.entries.iter() {
            if out.len() >= max_entries {
                truncated = true;
                break 'walk;
            }
            let n = e.filename.to_str_lossy();
            let p = if dir.is_empty() { n.into_owned() } else { format!("{dir}/{n}") };
            let size = if e.mode.is_blob() || e.mode.is_link() { Some(g.find_header(e.oid)?.size()) } else { None };
            let j = tree_entry_json(api, &p, e.mode, e.oid, size);
            if bytes + j.len() + 1 > max_bytes {
                truncated = true;
                break 'walk;
            }
            bytes += j.len() + 1;
            if recursive && e.mode.is_tree() {
                stack.push((p.clone(), e.oid.to_owned()));
            }
            out.push((p, j));
        }
    }
    if recursive {
        out.sort_by(|a, b| a.0.cmp(&b.0));
    }
    let mut b = Vec::with_capacity(96 + api.len() + bytes);
    let s = |b: &mut Vec<u8>, v: &str| serde_json::to_writer(&mut *b, v).expect("string to a Vec");
    b.extend_from_slice(br#"{"sha":""#);
    b.extend_from_slice(tree.to_string().as_bytes());
    b.extend_from_slice(br#"","url":"#);
    s(&mut b, &format!("{api}/git/trees/{tree}"));
    b.extend_from_slice(br#","tree":["#);
    for (i, (_, j)) in out.iter().enumerate() {
        if i > 0 {
            b.push(b',');
        }
        b.extend_from_slice(j);
    }
    write!(b, r#"],"truncated":{truncated}}}"#).expect("write to a Vec");
    Ok(b)
}

/// Objects by id, for GitHub's git database API.
/// `{oid, kind: "tree", recursive?, api}` → GitHub's git/trees body, `{sha, url, tree: [{path,
/// mode, type, sha, size?, url?}], truncated}`, at most `MAX_TREE` entries and `MAX_TREE_BYTES`, URLs under `api`
/// (a commit or tag id peels to its tree);
/// `{oid, kind: "blob", encoding?: "base64"}` → the blob's bytes (base64 text with `encoding`), with
/// `x-githost-oid` and `x-githost-size` (the decoded size), for the gateway to stream; 413 past
/// `MAX_BLOB`.
fn object(g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
    // A blob past MAX_BLOB is refused from its header, before it is inflated.
    if kind == "blob"
        && let Ok(h) = g.find_header(id)
        && h.kind() == gix::object::Kind::Blob
        && h.size() > MAX_BLOB
    {
        return Ok(Out::Json(413, json!({"error": "blob too large", "size": h.size()})));
    }
    // A large blob counts against the builds' memory while it's read and answered (flight.rs).
    let permit = match g.find_header(id) {
        Ok(h) if kind == "blob" && h.kind() == gix::object::Kind::Blob => match crate::flight::blob_permit(h.size(), o.get("encoding").and_then(Value::as_str) == Some("base64")) {
            Ok(p) => p,
            Err(busy) => return Ok(api::busy_answer(&busy)),
        },
        _ => crate::flight::BlobPermit(None),
    };
    let Ok(obj) = g.find_object(id) else { return Ok(api::not_found("object")) };
    match kind {
        "blob" => {
            if obj.kind != gix::object::Kind::Blob {
                return Ok(api::not_found("blob"));
            }
            let size = obj.data.len();
            let data = match o.get("encoding").and_then(Value::as_str) {
                Some("base64") => base64(&obj.data).into_bytes(),
                _ => obj.detach().data,
            };
            Ok(Out::Blob { data, oid: id.to_string(), size, permit })
        }
        "tree" => {
            let Ok(tree) = obj.peel_to_tree() else { return Ok(api::not_found("tree")) };
            let recursive = o.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            let api_base = o.get("api").and_then(Value::as_str).unwrap_or("");
            Ok(Out::JsonBytes(git_tree(g, tree.id, recursive, api_base, MAX_TREE, MAX_TREE_BYTES)?))
        }
        _ => Ok(Out::Json(400, json!({"error": "kind must be tree or blob"}))),
    }
}

/// Largest README source rendered; past it the rest is cut (and `truncated` set).
const README_MAX: usize = 512 << 10;

/// The extensions GitHub renders as Markdown.
const MARKDOWN_EXT: [&str; 5] = [".md", ".markdown", ".mdown", ".mkdn", ".mkd"];

/// `{commit, path (a directory, default the root), links: {blob, tree, raw}}` →
/// `{path, name, oid, size, markup: "markdown"|"text", html, truncated}`, or 404 when the directory
/// has no README. The pick follows GitHub: `README.md` (any case, any Markdown extension) first,
/// then any other `README*` (rendered as text). `links` are URL templates with `{path}` (the
/// repository path, percent-encoded): relative links go to `tree` for directories and `blob`
/// otherwise, relative images to `raw`. Without templates, relative URLs are left as written.
///
/// With `file: true`, `path` may also name a Markdown file (any extension in `MARKDOWN_EXT`), which
/// is rendered the same way, its relative links resolved from its own directory; any other file is
/// a 422. Same bounds: one blob, at most `README_MAX` of it.
fn readme(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let mut dir = api::clean_path(o);
    let is_md = |lower: &str| MARKDOWN_EXT.iter().any(|x| lower.ends_with(x));
    let found = if o.get("file").and_then(Value::as_bool) == Some(true)
        && !dir.is_empty()
        && let Some(e) = g.find_commit(commit)?.tree()?.lookup_entry_by_path(&dir)?
        && e.mode().is_blob()
    {
        let (parent, name) = dir.rsplit_once('/').map(|(p, n)| (p.to_owned(), n.to_owned())).unwrap_or((String::new(), dir.clone()));
        if !is_md(&name.to_ascii_lowercase()) {
            return Ok(Out::Json(422, json!({"error": "not a Markdown file"})));
        }
        dir = parent;
        Some((1, name, e.object_id()))
    } else {
        let Some(tree) = api::tree_at(g, commit, &dir)? else { return Ok(api::not_found("directory")) };
        let mut best: Option<(u8, String, ObjectId)> = None;
        for e in tree.decode()?.entries.iter() {
            if !e.mode.is_blob() {
                continue;
            }
            let name = e.filename.to_str_lossy();
            let lower = name.to_ascii_lowercase();
            let rank = match lower.strip_prefix("readme") {
                Some("") => 3,
                Some(ext) if MARKDOWN_EXT.contains(&ext) => 1,
                Some(ext) if ext.starts_with('.') => if ext == ".txt" { 2 } else { 4 },
                _ => continue,
            };
            if best.as_ref().is_none_or(|(r, n, _)| (rank, lower.as_str()) < (*r, n.to_ascii_lowercase().as_str())) {
                best = Some((rank, name.into_owned(), e.oid.to_owned()));
            }
        }
        best
    };
    let Some((rank, name, id)) = found else { return Ok(api::not_found("README")) };
    let blob = g.find_blob(id)?;
    let size = blob.data.len();
    let truncated = size > README_MAX;
    // Cut on a character boundary (a UTF-8 continuation byte is 0b10xxxxxx).
    let mut end = size.min(README_MAX);
    while end > 0 && end < size && blob.data[end] & 0xC0 == 0x80 {
        end -= 1;
    }
    let src = String::from_utf8_lossy(&blob.data[..end]);
    let path = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
    let template = |k: &str| o.get("links").and_then(|l| l.get(k)).and_then(Value::as_str).map(str::to_owned);
    let (blob_t, tree_t, raw_t) = (template("blob"), template("tree"), template("raw"));
    let root = g.find_commit(commit)?.tree()?;
    let resolve = |url: &str, kind: markdown::Target| -> Option<String> {
        let target = markdown::join(&dir, url);
        let t = match kind {
            markdown::Target::Image => raw_t.as_ref()?,
            markdown::Target::Link => {
                let is_dir = target.is_empty()
                    || url.ends_with('/')
                    || or_missed(&format!("readme link {target}"), root.clone().lookup_entry_by_path(&target)).flatten().is_some_and(|e| e.mode().is_tree());
                if is_dir { tree_t.as_ref()? } else { blob_t.as_ref()? }
            }
        };
        Some(t.replace("{path}", &markdown::encode_path(&target)))
    };
    let (markup, html) = if rank == 1 { ("markdown", markdown::render(&src, &resolve)) } else { ("text", markdown::plain(&src)) };
    Ok(Out::Json(200, json!({"path": path, "name": name, "oid": id.to_string(), "size": size,
        "markup": markup, "html": html, "truncated": truncated})))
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
    // Before the cache: what was kept for a commit since removed isn't served.
    let root = g.find_commit(commit)?.tree()?;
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
    let size = match root.lookup_entry_by_path(&path)? {
        Some(e) if e.mode().is_blob() => g.find_header(e.object_id())?.size(),
        _ => return Ok(api::not_found("file")),
    };
    if size > MAX_BLAME_BYTES {
        return Ok(Out::Json(422, json!({
            "error": format!("Too large: {path} is {size} bytes, and blame reads files up to {MAX_BLAME_BYTES} bytes."),
            "cap": "size", "size": size,
        })));
    }
    let mut opts = gix::repository::blame_file::Options { rewrites: Some(Default::default()), ..Default::default() };
    if !ranges.is_empty() {
        opts.ranges = gix::blame::BlameRanges::from_one_based_inclusive_ranges(ranges.iter().map(|&(a, b)| a..=b).collect())?;
    }
    let t = std::time::Instant::now();
    let caps = Caps::new(g, BLAME_TIME, BLAME_COMMITS);
    let res = caps.blame(g, path.as_bytes().as_bstr(), commit, opts);
    // Checked before the result: a capped read ends the blame whether gix reports it or not.
    if let Some(cap) = caps.hit.get() {
        eprintln!("blame {repo} {path}: over the {cap:?} cap after {} commits, {:?}", caps.commits.get(), t.elapsed());
        return Ok(Out::Json(422, blame_capped(&path, cap, caps.commits.get(), t.elapsed())));
    }
    let out = res?;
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
    // Not kept when the walk missed an object: `handle` runs it again over every pack, and that
    // answer is the one to keep.
    if !MISSED.get() {
        write_atomic(&file, &serde_json::to_vec(&v)?).ok();
    }
    v.as_object_mut().map(|m| m.remove("key"));
    v["cached"] = json!(false);
    Ok(Out::Json(200, v))
}

/// Blame's caps, as GitHub times blame out: past either, blame stops and answers 422 with the
/// cap it hit. Commits read bound both time and memory (at 1M commits an uncapped blame of a
/// line that never changed took 43–95 s and +4.6 GB of engine: ~4.6 KB per commit walked).
const BLAME_TIME: std::time::Duration = std::time::Duration::from_secs(10);
const BLAME_COMMITS: usize = 50_000;

/// The 422 body of a capped blame: GitHub's "Timeout", which cap, and how to narrow it.
fn blame_capped(path: &str, cap: Cap, walked: usize, took: std::time::Duration) -> Value {
    timeout_json(
        &format!("blame of {path}"),
        (cap, BLAME_TIME, BLAME_COMMITS, walked, took),
        "Narrow it: blame a range of lines (ranges=10-20), or a range of commits by starting from an older one (ref=<commit>).",
    )
}

/// A capped walk's 422 body, as GitHub times out: `Timeout: <what> took too long to compute
/// (<which cap>). <advice>`, plus `{cap: "time"|"commits", commitsTraversed, ms}`.
pub(crate) fn timeout_json(what: &str, (cap, time, max, walked, took): (Cap, std::time::Duration, usize, usize, std::time::Duration), advice: &str) -> Value {
    let (name, why) = match cap {
        Cap::Time => ("time", format!("it took longer than {} s", time.as_secs())),
        Cap::Commits => ("commits", format!("it walked more than {max} commits of history")),
    };
    json!({
        "error": format!("Timeout: {what} took too long to compute ({why}). {advice}"),
        "cap": name, "commitsTraversed": walked, "ms": took.as_millis() as u64,
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Cap {
    Time,
    Commits,
}

/// The repository's objects, counting the commits blame reads and refusing reads past a cap,
/// which ends gix's blame with an error (it has no interrupt of its own).
pub(crate) struct Caps {
    started: std::time::Instant,
    time: std::time::Duration,
    deadline: std::time::Instant,
    max_commits: usize,
    commits: std::cell::Cell<usize>,
    hit: std::cell::Cell<Option<Cap>>,
    odb: gix::OdbHandle,
}

impl Caps {
    pub(crate) fn new(g: &gix::Repository, time: std::time::Duration, max_commits: usize) -> Self {
        let odb = g.objects.clone();
        let started = std::time::Instant::now();
        Caps { started, time, deadline: started + time, max_commits, commits: 0.into(), hit: None.into(), odb }
    }

    /// The 422 body if a cap was hit (whether or not the walk reported the refused read).
    pub(crate) fn timeout(&self, what: &str, advice: &str) -> Option<Value> {
        let cap = self.hit.get()?;
        eprintln!("{what}: over the {cap:?} cap after {} commits, {:?}", self.commits.get(), self.started.elapsed());
        Some(timeout_json(what, (cap, self.time, self.max_commits, self.commits.get(), self.started.elapsed()), advice))
    }

    /// `g.blame_file`, through the caps.
    fn blame(&self, g: &gix::Repository, path: &gix::bstr::BStr, commit: ObjectId, o: gix::repository::blame_file::Options) -> Res<gix::blame::Outcome> {
        let options = gix::blame::Options {
            diff_algorithm: match o.diff_algorithm {
                Some(a) => a,
                None => g.diff_algorithm()?,
            },
            ranges: o.ranges,
            since: o.since,
            rewrites: o.rewrites,
            debug_track_path: false,
        };
        let mut cache = g.diff_resource_cache_for_tree_diff()?;
        Ok(gix::blame::file(self, gix::blame::Start::Commit(commit), g.commit_graph_if_enabled()?, &mut cache, path, options)?)
    }

    fn stop(&self, cap: Cap) -> gix::Error {
        self.hit.set(Some(cap));
        gix::Error::from_error(std::io::Error::other(format!("blame over its {cap:?} cap")))
    }
}

impl gix::objs::Find for Caps {
    fn try_find<'a>(&self, id: &gix::oid, buffer: &'a mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'a>>> {
        if let Some(cap) = self.hit.get() {
            return Err(self.stop(cap));
        }
        if std::time::Instant::now() > self.deadline {
            return Err(self.stop(Cap::Time));
        }
        let found = self.odb.try_find(id, buffer)?;
        if found.is_none() {
            // gix's commit graph takes a parent it can't find as no parent (a merge base walk
            // answers "none" for it): noted, so a narrowed read runs again over every pack.
            let _: Option<()> = or_missed("a walk", Err(format!("{id} not found")));
        }
        if found.as_ref().is_some_and(|d| d.kind == gix::objs::Kind::Commit) {
            self.commits.set(self.commits.get() + 1);
            if self.commits.get() > self.max_commits {
                return Err(self.stop(Cap::Commits));
            }
        }
        Ok(found)
    }
}

impl gix::objs::FindHeader for Caps {
    fn try_header(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>> {
        self.odb.try_header(id)
    }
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
    if let Some(over) = archive_over(g, tree, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_BYTES)? {
        return Ok(Out::Json(413, over));
    }
    // Streamed to R2 in parts as it is written (`Upload`): no copy on disk.
    let bytes = {
        let (stream, _index) = g.worktree_stream(tree)?;
        let mut up = super::Upload::new(cfg, &format!("{}/internal/packs/{key}", cfg.gateway), &key);
        let opts = gix_archive::Options {
            format,
            tree_prefix: if prefix.is_empty() { None } else { Some(prefix.clone().into()) },
            modification_time: commit_time(&c),
        };
        let stop = std::sync::atomic::AtomicBool::new(false);
        g.worktree_archive(stream, Forward { inner: &mut up, at: 0 }, gix::progress::Discard, &stop, opts)?;
        up.finish()?
    };
    write_atomic(&marker, bytes.to_string().as_bytes())?;
    Ok(Out::Json(200, json!({"key": key, "bytes": bytes, "cached": false})))
}

/// The 413 body when a tree is past an archive's caps (entries or bytes, from object headers), or
/// None. Stops at the first cap passed, so it reads at most `max_entries` + 1 entries.
fn archive_over(g: &gix::Repository, tree: ObjectId, max_entries: usize, max_bytes: u64) -> Res<Option<Value>> {
    let (mut entries, mut bytes) = (0usize, 0u64);
    let mut stack = vec![tree];
    while let Some(tid) = stack.pop() {
        let t = g.find_tree(tid)?;
        for e in t.decode()?.entries.iter() {
            entries += 1;
            if e.mode.is_tree() {
                stack.push(e.oid.to_owned());
            } else if e.mode.is_blob() || e.mode.is_link() {
                bytes += g.find_header(e.oid)?.size();
            }
            if entries > max_entries || bytes > max_bytes {
                return Ok(Some(json!({
                    "error": format!("Too large: an archive holds at most {max_entries} entries and {max_bytes} bytes; clone the repository instead."),
                    "cap": if entries > max_entries { "entries" } else { "bytes" },
                    "entriesRead": entries,
                })));
            }
        }
    }
    Ok(None)
}

/// A writer gix's archive call accepts (it asks for `Seek`, for zip) that only goes forward:
/// rawzip writes each entry's sizes in a data descriptor after its data and never seeks, and
/// tar.gz is a stream. It answers where it is, and refuses any real seek, so a gix that starts
/// seeking fails the archive instead of writing a wrong one.
struct Forward<W> {
    inner: W,
    at: u64,
}

impl<W: std::io::Write> std::io::Write for Forward<W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(data)?;
        self.at += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<W> std::io::Seek for Forward<W> {
    fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
        match to {
            std::io::SeekFrom::Current(0) => Ok(self.at),
            std::io::SeekFrom::Start(n) if n == self.at => Ok(self.at),
            _ => Err(std::io::Error::other("archive: the writer streams to R2 and can't seek")),
        }
    }
}

pub(crate) fn base64(data: &[u8]) -> String {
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

/// Most documents one `markdown` call renders, and the most bytes of each (longer ones are cut).
/// A pull request's page is its body, a page of 100 reviews and one of 100 review comments, each
/// cut where it suggests a change (apps/gateway/src/bodies.ts): 512 leaves room for that.
const MAX_DOCS: usize = 512;
/// Most commit id prefixes one `markdown` call resolves.
const MAX_SHAS: usize = 100;
const MAX_DOC: usize = 128 * 1024;

/// `{docs: [markdown]}` → `{html: [html]}`: each rendered as a README is (CommonMark plus GitHub's
/// extensions, sanitized), relative links left as written. At most MAX_DOCS, each cut at MAX_DOC.
fn markdown_docs(o: &Value, refs: Option<&markdown::Refs>) -> Value {
    let html: Vec<String> = o
        .get("docs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_DOCS)
        .map(|d| {
            let s = d.as_str().unwrap_or("");
            let mut end = s.len().min(MAX_DOC);
            while !s.is_char_boundary(end) {
                end -= 1;
            }
            markdown::render_with(&s[..end], &|_, _| None, refs)
        })
        .collect();
    json!({ "html": html })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A commit's page while other commits nobody has opened are opened beside it: BENCH_REPO names
    /// the repository, BENCH_COMMIT the commit, BENCH_OTHERS the others. Run on as many cores as
    /// the engine's container has (`taskset -c 0`).
    #[test]
    #[ignore = "a benchmark: BENCH_REPO names the repository"]
    fn commit_page_under_load() {
        let of = |k: &str| std::env::var(k).unwrap();
        let repo = PathBuf::from(of("BENCH_REPO"));
        let commits: Vec<String> = of("BENCH_COMMIT").split_whitespace().map(str::to_owned).collect();
        let others: Vec<String> = of("BENCH_OTHERS").split_whitespace().map(str::to_owned).collect();
        println!("cores {:?}, {} others", std::thread::available_parallelism(), others.len());
        highlight::tokens("a.ts", b"const a = 1;\n");
        let fresh = |n: &str| {
            let data = std::env::temp_dir().join(format!("commit-load-{}-{n}", std::process::id()));
            std::fs::remove_dir_all(&data).ok();
            std::fs::create_dir_all(&data).unwrap();
            Cfg { data, ..crate::upload_tests::cfg("http://127.0.0.1:9") }
        };
        let cores = std::thread::available_parallelism().unwrap().get();
        let free = || DiffHl::new(&fresh("slots")).slots.free.load(std::sync::atomic::Ordering::Acquire);
        let idle = || {
            while free() < cores {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        };
        let view = |cfg: &Cfg, id: &str, hl: bool| {
            let g = api::open(&repo).unwrap();
            let t = std::time::Instant::now();
            let Out::Json(200, v) = commit(cfg, &g, &json!({"oid": id, "hl": hl})).unwrap() else { panic!("not a 200") };
            (t.elapsed(), v["hlLate"] == json!(true))
        };
        for c in &commits {
            let cfg = fresh("alone");
            println!("{c} alone, plain: {:?}", view(&cfg, c, false));
            println!("{c} alone, highlighted, first: {:?}", view(&cfg, c, true));
            idle();
            println!("{c} alone, highlighted, again: {:?}", view(&cfg, c, true));
            idle();
            println!("{c} alone, highlighted, third: {:?}", view(&cfg, c, true));
            idle();
        }
        for every in [10u64, 5, 3] {
            let cfg = fresh(&format!("every-{every}"));
            let stop = std::sync::atomic::AtomicBool::new(false);
            let open = std::sync::atomic::AtomicUsize::new(0);
            std::thread::scope(|s| {
                s.spawn(|| {
                    for id in &others {
                        if stop.load(std::sync::atomic::Ordering::Acquire) {
                            break;
                        }
                        let (cfg, view, open) = (&cfg, &view, &open);
                        s.spawn(move || {
                            open.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                            let t = view(cfg, id, true);
                            open.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                            println!("  every {every} s: other {id} {t:?}");
                        });
                        std::thread::sleep(std::time::Duration::from_secs(every));
                    }
                });
                std::thread::sleep(std::time::Duration::from_secs(60));
                for c in &commits {
                    let was = (open.load(std::sync::atomic::Ordering::Acquire), cores - free());
                    println!("every {every} s, (open, highlighting) {was:?}: {c} plain {:?}", view(&cfg, c, false));
                    let was = (open.load(std::sync::atomic::Ordering::Acquire), cores - free());
                    println!("every {every} s, (open, highlighting) {was:?}: {c} highlighted {:?}", view(&cfg, c, true));
                }
                stop.store(true, std::sync::atomic::Ordering::Release);
            });
            idle();
        }
    }

    /// `CodeAction` names (apps/engine/src/engine.ts) that code::handle doesn't serve, each with
    /// why. Adding a name to the union means an arm, or a line here.
    const NOT_HERE: &[(&str, &str)] = &[
        ("search", "its own route, /repos/:r/search/:op (main.rs)"),
        ("suggest", "writes a commit: the same as merge"),
        ("tree-delta", "the mirror's, served by api::handle only"),
    ];

    /// A merge writes its pack only with the `write` EngineDomain passes on a push grant, for its
    /// own repository, and a key under it: a read's body (no `write`) is refused before any work.
    #[test]
    fn a_merge_without_its_repositorys_write_is_refused() {
        let cfg = Cfg {
            data: std::env::temp_dir().join(format!("code-merge-{}", std::process::id())),
            gateway: String::new(),
            inbound: String::new(),
            egress: String::new(),
            grants: std::sync::Arc::default(),
            fill: std::sync::Arc::default(),
            wait: crate::flight::WAIT_CAP,
        };
        let status = |body: Value| match handle(&cfg, "merge", &serde_json::to_vec(&body).unwrap(), None) {
            Out::Json(s, _) => s,
            _ => 0,
        };
        let (ours, theirs) = ("1".repeat(40), "2".repeat(40));
        let at = |write: Value, key: &str| json!({"repo": "m1", "packs": [], "write": write, "key": key, "ours": ours, "theirs": theirs});
        assert_eq!(status(at(Value::Null, "m1/1-merge.pack")), 403, "a read's body");
        assert_eq!(status(at(json!("m2"), "m1/1-merge.pack")), 403, "another repository's write");
        assert_eq!(status(at(json!("m1"), "m2/1-merge.pack")), 403, "a key outside the write");
        // Past the gate, the merge itself: its commits aren't here (500), but it ran.
        assert_eq!(status(at(json!("m1"), "m1/1-merge.pack")), 500);
        std::fs::remove_dir_all(&cfg.data).ok();
    }

    /// Every name in the `CodeAction` union has an arm in code::handle or a reason in NOT_HERE: a
    /// missing arm answers 404 "unknown action" to callers whose unit suites see only a fake engine
    /// (dirs, mergeability and tags once did).
    #[test]
    fn every_code_action_has_an_arm_or_a_reason() {
        let ts = include_str!("../../../apps/engine/src/engine.ts");
        let start = ts.find("export type CodeAction =").expect("CodeAction in engine.ts");
        let union = &ts[start + "export type CodeAction =".len()..];
        let union = &union[..union.find(';').expect("CodeAction's end")];
        let names: Vec<&str> = union.split('|').map(|s| s.trim().trim_matches('"')).filter(|s| !s.is_empty()).collect();
        assert!(
            names.iter().all(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')),
            "CodeAction parsed as plain names: {names:?}"
        );
        assert!(names.contains(&"tree") && names.contains(&"dirs"), "read the union: {names:?}");
        for (n, _) in NOT_HERE {
            assert!(names.contains(n), "NOT_HERE names {n}, which CodeAction doesn't");
        }
        let cfg = Cfg {
            data: std::env::temp_dir().join(format!("code-arms-{}", std::process::id())),
            gateway: String::new(),
            inbound: String::new(),
            egress: String::new(),
            grants: std::sync::Arc::default(),
            fill: std::sync::Arc::default(),
            wait: crate::flight::WAIT_CAP,
        };
        // An empty repository and no params: each action may refuse its input, but none may be
        // unknown.
        let unknown = |n: &str| match handle(&cfg, n, br#"{"repo":"arms","packs":[]}"#, None) {
            Out::Json(404, v) => v["error"] == "unknown action",
            _ => false,
        };
        assert!(unknown("no-such-action"), "the check itself sees an unknown action");
        let missing: Vec<&&str> = names.iter().filter(|n| !NOT_HERE.iter().any(|(m, _)| m == *n) && unknown(n)).collect();
        let served: Vec<&&str> = NOT_HERE.iter().map(|(n, _)| n).filter(|n| !unknown(n)).collect();
        std::fs::remove_dir_all(&cfg.data).ok();
        assert!(missing.is_empty(), "CodeAction names with no arm in code::handle and no reason: {missing:?}");
        assert!(served.is_empty(), "NOT_HERE names code::handle serves: {served:?}");
    }

    #[test]
    fn patch_hl_follows_both_sides() {
        let tok = |t: &str| json!([["t-k", t]]);
        let old = vec![tok("a"), tok("b"), tok("c")];
        let new = vec![tok("a"), tok("B"), tok("c"), tok("d")];
        let patch = "@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d\n\\ No newline at end of file\n";
        let v = patch_hl(patch, Some(&old), Some(&new));
        let v = v.as_array().unwrap();
        assert_eq!(v.len(), 7);
        assert!(v[0].is_null() && v[6].is_null());
        assert_eq!(v[1], tok("a"));
        assert_eq!(v[2], tok("b"));
        assert_eq!(v[3], tok("B"));
        assert_eq!(v[5], tok("d"));
        // Tokens that don't spell the line are dropped, and a file with none has no hl.
        assert!(patch_hl("@@ -1 +1 @@\n-x\n+y\n", Some(&old), Some(&new)).is_null());
        assert!(patch_hl(patch, None, None).is_null());
    }

    /// tree-commits' answer for `path` at `commit`: each name's commit, and complete.
    fn last_commits(g: &gix::Repository, commit: ObjectId, path: &str, max_scan: Option<u64>) -> (HashMap<String, String>, bool, Value) {
        let mut o = json!({"commit": commit.to_string(), "path": path});
        if let Some(n) = max_scan {
            o["maxScan"] = json!(n);
        }
        let Out::Json(200, v) = tree_commits(g, &o).unwrap() else { panic!("not a 200") };
        let entries = v["entries"].as_object().unwrap().iter().map(|(k, x)| (k.clone(), x.as_str().unwrap().to_owned())).collect();
        for id in v["entries"].as_object().unwrap().values() {
            assert!(v["commits"][id.as_str().unwrap()].is_object(), "each commit is answered once, in commits");
        }
        (entries, v["complete"].as_bool().unwrap(), v["before"].clone())
    }

    #[test]
    fn tree_commits_names_each_rows_last_change() {
        let r = crate::merge::tests::Repo::new("tree-commits");
        let a = r.commit("a.txt", "1", "a");
        let b = r.commit("docs/b.md", "1", "b");
        let c = r.commit("a.txt", "2", "a again");
        let d = r.commit("docs/c.md", "1", "c");
        let g = r.open();
        let (root, complete, before) = last_commits(&g, d, "", None);
        assert!(complete && before.is_null());
        assert_eq!(root["a.txt"], c.to_string());
        assert_eq!(root["docs"], d.to_string(), "a directory's last change is its newest file's");
        let (docs, complete, _) = last_commits(&g, d, "docs", None);
        assert!(complete);
        assert_eq!(docs["b.md"], b.to_string());
        assert_eq!(docs["c.md"], d.to_string());
        let _ = a;
    }

    #[test]
    fn tree_commits_follows_the_parent_a_merge_kept() {
        // A side branch changes x.txt later than main does, and the merge keeps main's x.txt: git
        // log -1 -- x.txt names main's commit, not the side's newer one the merge discarded.
        let r = crate::merge::tests::Repo::new("tree-commits-merge");
        r.commit("x.txt", "base", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("y.txt", "side", "side y");
        r.git(&["checkout", "-q", "main"]);
        let main_x = r.commit("x.txt", "main", "main x");
        r.git(&["checkout", "-q", "side"]);
        r.commit("x.txt", "side", "side x, later");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "-X", "ours", "--no-edit", "side"]);
        r.commit("z.txt", "after", "after the merge");
        let tip = r.head();
        let g = r.open();
        let (rows, complete, _) = last_commits(&g, tip, "", None);
        assert!(complete);
        assert_eq!(rows["x.txt"], main_x.to_string());
        let logged = r.git(&["log", "-1", "--format=%H", "--", "x.txt"]);
        assert_eq!(rows["x.txt"], logged.trim());
        let logged_y = r.git(&["log", "-1", "--format=%H", "--", "y.txt"]);
        assert_eq!(rows["y.txt"], logged_y.trim());
    }

    /// `noMerges`: the log walks through a merge to both its sides' commits but doesn't list it, and
    /// the commits it joined name it.
    #[test]
    fn log_leaves_merges_out_when_asked() {
        let r = crate::merge::tests::Repo::new("log-no-merges");
        r.commit("x.txt", "0", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("y.txt", "side", "side y");
        r.commit("z.txt", "side", "side z");
        r.git(&["checkout", "-q", "main"]);
        r.commit("x.txt", "1", "main x");
        r.git(&["merge", "-q", "--no-ff", "--no-edit", "side"]);
        let tip = r.head().to_string();
        let g = r.open();
        let page = |o: serde_json::Value| crate::api::log_page(&g.objects, &g.objects, &o).unwrap();
        let subject = |c: &serde_json::Value| c["message"].as_str().unwrap().lines().next().unwrap().to_string();
        let all = page(serde_json::json!({"start": [tip]}));
        assert_eq!(all.len(), 5);
        assert!(subject(&all[0]).starts_with("Merge branch"));
        let plain = page(serde_json::json!({"start": [tip], "noMerges": true}));
        let mut subjects: Vec<_> = plain.iter().map(subject).collect();
        subjects.sort();
        assert_eq!(subjects, ["base", "main x", "side y", "side z"]);
        // Only the side's commits landed in the merge: main's own were on main already.
        let landed: Vec<_> = plain.iter().map(|c| (subject(c), c.get("landedIn").and_then(|v| v.as_str()).map(str::to_owned))).collect();
        let want = |s: &str| landed.iter().find(|(x, _)| x == s).unwrap().1.clone();
        assert_eq!(want("side y").as_deref(), Some(tip.as_str()));
        assert_eq!(want("side z").as_deref(), Some(tip.as_str()));
        assert_eq!(want("main x"), None);
        assert_eq!(want("base"), None);
    }

    /// `hide`: a landing's own commits, through a merge, without what the branch already had; and no
    /// answer rather than a part of one when there are more than the walk's cap.
    #[test]
    fn history_hides_what_the_old_tip_reaches() {
        let r = crate::merge::tests::Repo::new("history-hide");
        r.commit("x.txt", "0", "base");
        let old = r.commit("x.txt", "1", "main x");
        r.git(&["checkout", "-q", "-b", "side", "HEAD~1"]);
        r.commit("y.txt", "side", "side y");
        let side_x = r.commit("x.txt", "1", "side x, the same");
        let side_x2 = r.commit("x.txt", "2", "side x again");
        r.git(&["checkout", "-q", "main"]);
        // Both sides changed x.txt: the merge takes the side's.
        r.git(&["merge", "-q", "--no-ff", "--no-edit", "-X", "theirs", "side"]);
        let new = r.head();
        let g = r.open();
        let ask = |more: Value| {
            let mut o = json!({"start": [new.to_string()], "path": "x.txt"});
            o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            let v = history(&g, &o).unwrap();
            let oids: Vec<String> = v["commits"].as_array().unwrap().iter().map(|c| c["oid"].as_str().unwrap().to_owned()).collect();
            (oids, v["next"].clone())
        };
        let hide = json!([old.to_string()]);
        let (got, next) = ask(json!({"hide": hide}));
        assert_eq!((got, next), (vec![side_x2.to_string(), side_x.to_string()], Value::Null));
        let (all, _) = ask(json!({}));
        assert!(all.len() > 2, "{all:?}");
        let (none, next) = ask(json!({"hide": hide, "maxScan": 2}));
        assert_eq!((none.len(), next), (0, json!("")));
    }

    #[test]
    fn workflows_answer_the_head_commit_and_what_changed_when_a_file_asks() {
        let r = crate::merge::tests::Repo::new("workflows-changed");
        r.commit(".github/workflows/ci.yml", "on: push\n", "plain");
        let g = r.open();
        let plain = workflows(&g, &json!({"commit": r.head().to_string()})).unwrap();
        assert_eq!(plain["files"][0]["path"], ".github/workflows/ci.yml");
        assert_eq!(plain["head"]["message"].as_str().unwrap().trim(), "plain");
        assert_eq!(plain["head"]["id"], r.head().to_string());
        assert!(plain["changed"].is_null(), "no file says paths, so nothing is compared");

        let base = r.commit(".github/workflows/ci.yml", "on: {push: {paths: [src/**]}}\n", "asks");
        r.git(&["checkout", "-q", "-b", "side"]);
        let first = r.commit("src-a.txt", "a", "a");
        r.commit("src-b.txt", "b", "b");
        let side = r.head().to_string();
        r.git(&["checkout", "-q", "main"]);
        let moved = r.commit("other.txt", "o", "main moves");
        let g = r.open();
        let ask = |o: Value| workflows(&g, &o).unwrap()["changed"].clone();
        // A push: from where the branch was, or from the parent when it's new.
        assert_eq!(ask(json!({"commit": side, "since": base.to_string()})), json!(["src-a.txt", "src-b.txt"]));
        assert_eq!(ask(json!({"commit": side, "since": first.to_string()})), json!(["src-b.txt"]));
        assert_eq!(ask(json!({"commit": side})), json!(["src-b.txt"]));
        // Read at one commit, counted at another: main's files, the side's change.
        assert_eq!(ask(json!({"commit": moved.to_string(), "changed_of": side, "since": moved.to_string(), "fork_point": true})), json!(["src-a.txt", "src-b.txt"]));
        // Asked for, whatever the files say.
        assert_eq!(ask(json!({"commit": base.to_string(), "since": base.to_string(), "changes": true})), json!([]));
        assert!(ask(json!({"commit": plain["head"]["id"], "since": base.to_string()})).is_null());
        assert_eq!(ask(json!({"commit": plain["head"]["id"], "since": base.to_string(), "changes": true})), json!([".github/workflows/ci.yml"]));
        // A pull request: what it changes, not what its base did since.
        assert_eq!(ask(json!({"commit": side, "since": moved.to_string(), "fork_point": true})), json!(["src-a.txt", "src-b.txt"]));
        // A base that isn't here: not known.
        assert!(ask(json!({"commit": side, "since": "1".repeat(40)})).is_null());
    }

    #[test]
    fn tree_commits_stops_at_its_cap_and_says_what_it_reached() {
        let r = crate::merge::tests::Repo::new("tree-commits-cap");
        let old = r.commit("old.txt", "1", "old");
        for i in 0..5 {
            r.commit("new.txt", &i.to_string(), "new");
        }
        let tip = r.head();
        let g = r.open();
        let (rows, complete, before) = last_commits(&g, tip, "", Some(3));
        assert!(!complete);
        assert_eq!(rows["new.txt"], tip.to_string());
        assert!(!rows.contains_key("old.txt"), "a row past the cap is absent, not guessed");
        let old_ms = g.find_commit(old).unwrap().time().unwrap().seconds * 1000;
        assert!(before.as_i64().unwrap() >= old_ms, "the missing row is older than `before`");
        let (rows, complete, _) = last_commits(&g, tip, "", None);
        assert!(complete);
        assert_eq!(rows["old.txt"], old.to_string());
    }

    #[test]
    fn pull_diff_carries_hl_within_the_budget() {
        let r = crate::merge::tests::Repo::new("diff-hl");
        let a = r.commit("a.rs", "fn main() {\n    let x = 1;\n}\n", "one");
        let b = r.commit("a.rs", "fn main() {\n    let x = 2;\n}\n", "two");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-hl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        // Without hl: no tokens. With it: the changed lines carry tokens that spell them.
        let plain = api::diff_trees(&g, Some(tree(a)), tree(b), None).unwrap();
        assert!(plain[0].get("hl").is_none());
        let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, HL_WAIT, HlSlots::new(1));
        let files = api::diff_trees(&g, Some(tree(a)), tree(b), Some(&mut hl)).unwrap();
        let lines = files[0]["hl"].as_array().expect("hl");
        let added = files[0]["patch"].as_str().unwrap().split('\n').position(|l| l.starts_with('+')).unwrap();
        let spelled: String = lines[added].as_array().unwrap().iter().filter_map(|t| t[1].as_str()).collect();
        assert_eq!(spelled, "    let x = 2;");
        // A spent budget highlights nothing new (cached blobs stay free): a fresh cache, no hl.
        let mut spent = DiffHl::at(cache.join("other"), 0, HL_WAIT, HlSlots::new(1));
        let files = api::diff_trees(&g, Some(tree(a)), tree(b), Some(&mut spent)).unwrap();
        assert!(files[0].get("hl").is_none());
        let _ = std::fs::remove_dir_all(&cache);
    }

    /// A response that goes before its highlighting is done says so, and once that's done behind it
    /// the next says nothing and carries it all.
    #[test]
    fn highlighting_out_of_time_is_said_and_done_behind_the_response() {
        let r = crate::merge::tests::Repo::new("diff-hl-late");
        let source = |x: usize| (0..4_000).map(|i| format!("fn f{i}() -> usize {{ {i} + {x} }}\n")).collect::<String>();
        let a = r.commit("a.rs", &source(1), "one");
        let b = r.commit("a.rs", &source(1).replace("{ 7 + 1 }", "{ 7 + 2 }"), "two");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-hl-late-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        let slots = HlSlots::new(1);
        let view = |wait: std::time::Duration| {
            let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, wait, slots.clone());
            let mut v = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
            DiffHl::say_late(Some(&hl), &mut v);
            v
        };
        // Every slot taken: plain, said to be late, and nothing highlighted, in the response or behind it.
        let taken = slots.take(1);
        let busy = view(std::time::Duration::from_secs(60));
        assert_eq!((&busy["hlLate"], busy["files"][0].get("hl")), (&json!(true), None));
        assert!(busy["files"][0]["patch"].is_string());
        assert!(!cache.exists());
        drop(taken);
        // A slot free again: the next view starts it.
        let first = view(std::time::Duration::ZERO);
        assert_eq!(first["hlLate"], true);
        let until = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while std::fs::read_dir(&cache).map_or(0, |d| d.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json")).count()) < 2 {
            assert!(std::time::Instant::now() < until, "never highlighted behind the response");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let next = view(std::time::Duration::ZERO);
        assert!(next.get("hlLate").is_none());
        assert!(next["files"][0]["hl"].is_array());
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[test]
    fn a_read_at_a_blobs_or_trees_id_is_a_commit_not_here() {
        let r = crate::merge::tests::Repo::new("another-kind");
        let c = r.commit("a.txt", "a\n", "one");
        let g = r.open();
        let tree = g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let blob = g.find_tree(tree).unwrap().lookup_entry_by_path("a.txt").unwrap().unwrap().object_id();
        let at = |action: &str, id: ObjectId| at_another_kind(&g, action, &json!({"commit": id.to_string(), "path": "a.txt"}));
        let not_here = |id: ObjectId| format!("no object {id} in this repository: it was never pushed here, or it's gone");
        for id in [blob, tree] {
            for action in READS_AT_COMMIT {
                let Some(Out::Json(404, v)) = at(action, id) else { panic!("{action} at {id}") };
                assert_eq!(v["error"], not_here(id), "the words of an id not here, never its kind");
            }
        }
        // A commit's id reads on; one not here is left to the read's own answer; other actions aren't asked.
        assert!(at("blob", c).is_none());
        assert!(at("blob", ObjectId::from_hex(&[b'7'; 40]).unwrap()).is_none());
        assert!(at("object", blob).is_none());
    }

    #[test]
    fn a_prefix_finds_the_commits_it_starts_and_nothing_else() {
        // Two thousand commits, so some four-digit prefix is surely shared (the birthday bound).
        let r = crate::merge::tests::Repo::new("prefix");
        let mut stream = String::new();
        for i in 0..2000 {
            let msg = format!("c{i}");
            stream += &format!("commit refs/heads/main\ncommitter a <a@x> {} +0000\ndata {}\n{msg}\n", 1_700_000_000 + i, msg.len());
        }
        let mut child = std::process::Command::new("git")
            .args(["fast-import", "--quiet"])
            .current_dir(&r.dir)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), stream.as_bytes()).unwrap();
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        let g = r.open();
        let all: Vec<String> = r.git(&["rev-list", "--all"]).lines().map(str::to_owned).collect();
        assert_eq!(all.len(), 2000);
        let find = |p: &str, keep: &dyn Fn(&ObjectId) -> bool| {
            let mut ids = HashSet::new();
            g.objects.lookup_prefix(gix::hash::Prefix::from_hex(p).unwrap(), Some(&mut ids)).unwrap();
            commits_among(ids.into_iter().collect(), |id| Ok(g.find_header(*id).ok().map(|h| h.kind())), keep).unwrap()
        };
        let sharing = |p: &str| {
            let mut v: Vec<String> = all.iter().filter(|c| c.starts_with(p)).cloned().collect();
            v.sort();
            v
        };
        let head = r.head().to_string();
        // A kind that can't be read fails the answer, never leaves a candidate out: two commits
        // with one unread would look like one, unique where git says ambiguous.
        let two: Vec<ObjectId> = all.iter().take(2).map(|c| ObjectId::from_hex(c.as_bytes()).unwrap()).collect();
        let first = two[0];
        let failing = commits_among(two, |id| if *id == first { Err("a get failed".into()) } else { Ok(Some(gix::object::Kind::Commit)) }, |_| true);
        assert!(failing.is_err());
        // Seven digits of one commit: that commit alone.
        assert_eq!(find(&head[..7], &|_| true), vec![head.clone()]);
        // A prefix two commits share: both, so ambiguous.
        let shared = all.iter().map(|c| &c[..4]).find(|p| sharing(p).len() >= 2).expect("a shared prefix");
        assert_eq!(find(shared, &|_| true), sharing(shared));
        // The tree's id names no commit (every commit here has the empty tree).
        let tree = r.git(&["rev-parse", "HEAD^{tree}"]);
        assert_eq!(find(&tree[..12], &|_| true), Vec::<String>::new());
        // What the caller can't read isn't there.
        assert_eq!(find(&head[..7], &|_| false), Vec::<String>::new());
    }

    #[test]
    fn markdown_files_render_like_readmes_when_asked() {
        let r = crate::merge::tests::Repo::new("md-file");
        r.write("README.md", "# top\n");
        r.write("docs/b.md", "x\n");
        r.write("docs/notes.txt", "plain\n");
        let c = r.commit("docs/Guide.MD", "# Guide\n\n[b](b.md) ![i](img.png)\n\n```mermaid\ngraph TD; A-->B\n```\n", "docs");
        let g = r.open();
        let links = json!({"blob": "/b/{path}", "tree": "/t/{path}", "raw": "/r/{path}"});
        let ask = |path: &str, file: bool| match readme(&g, &json!({"commit": c.to_string(), "path": path, "file": file, "links": links})).unwrap() {
            Out::Json(s, v) => (s, v),
            _ => panic!("not json"),
        };
        let (s, v) = ask("docs/Guide.MD", true);
        assert_eq!(s, 200);
        assert_eq!((v["path"].as_str(), v["name"].as_str(), v["markup"].as_str()), (Some("docs/Guide.MD"), Some("Guide.MD"), Some("markdown")));
        let html = v["html"].as_str().unwrap();
        assert!(html.contains("<h1") && html.contains("href=\"/b/docs/b.md\"") && html.contains("src=\"/r/docs/img.png\""), "{html}");
        assert!(html.contains("language-mermaid"), "{html}");
        // Not Markdown: 422. Without `file`, a file path is still "no such directory".
        assert_eq!(ask("docs/notes.txt", true).0, 422);
        assert_eq!(ask("docs/Guide.MD", false).0, 404);
        // Directories still pick their README.
        let (s, v) = ask("", true);
        assert_eq!((s, v["path"].as_str()), (200, Some("README.md")));
    }

    #[test]
    fn big_directories_list_up_to_the_limit_and_say_truncated() {
        let r = crate::merge::tests::Repo::new("big-dir");
        for i in 0..12 {
            r.write(&format!("big/f{i:02}.txt"), &format!("{i}\n"));
        }
        r.write("big/sub/x.txt", "x\n");
        let c = r.commit("README.md", "# r\n", "twelve and a subdirectory");
        let g = r.open();
        let Out::Json(200, v) = contents(&g, &json!({"commit": c.to_string(), "path": "big", "limit": 5})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (5, &json!(true), &json!(13)));
        let Out::Json(200, v) = contents(&g, &json!({"commit": c.to_string(), "path": "big"})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"]), (13, &json!(false)));
        // /api tree: a directory counts all; recursive stops at the limit, total unknown (null).
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "path": "big", "limit": 5})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (5, &json!(true), &json!(13)));
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "recursive": true, "limit": 4})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (4, &json!(true), &Value::Null));
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "recursive": true})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (16, &json!(false), &json!(16)));
    }

    #[test]
    fn git_trees_stop_at_their_entry_and_byte_caps() {
        let r = crate::merge::tests::Repo::new("git-trees-caps");
        for i in 0..12 {
            r.write(&format!("big/f{i:02}.txt"), &format!("{i}\n"));
        }
        let c = r.commit("README.md", "# r\n", "twelve in a directory");
        let g = r.open();
        let tree = g.find_object(c).unwrap().peel_to_tree().unwrap().id;
        let read = |entries: usize, bytes: usize| -> Value { serde_json::from_slice(&git_tree(&g, tree, true, "https://h/api/v3/repos/o/r", entries, bytes).unwrap()).unwrap() };
        let count = |v: &Value| v["tree"].as_array().unwrap().len();
        // Whole: the root's two entries and big's twelve, sorted, not truncated.
        let whole = read(MAX_TREE, MAX_TREE_BYTES);
        assert_eq!((count(&whole), &whole["truncated"]), (14, &json!(false)));
        let paths: Vec<&str> = whole["tree"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
        assert!(paths.windows(2).all(|w| w[0] < w[1]), "recursive entries come sorted");
        // Exactly at the entry cap is whole; one under it is truncated.
        assert_eq!(read(14, MAX_TREE_BYTES)["truncated"], json!(false));
        let v = read(13, MAX_TREE_BYTES);
        assert_eq!((count(&v), &v["truncated"]), (13, &json!(true)));
        // The byte cap: the entries written stay within it, and the answer says truncated.
        let entries_bytes = |v: &Value| v["tree"].as_array().unwrap().iter().map(|e| serde_json::to_vec(e).unwrap().len() + 1).sum::<usize>();
        let cap = entries_bytes(&whole) / 3;
        let v = read(MAX_TREE, cap);
        assert!(count(&v) > 0 && count(&v) < 14, "some entries, not all: {}", count(&v));
        assert!(entries_bytes(&v) <= cap, "{} bytes of entries past a cap of {cap}", entries_bytes(&v));
        assert_eq!(v["truncated"], json!(true));
    }

    #[test]
    fn blob_head_sends_only_the_head_and_the_whole_size() {
        let r = crate::merge::tests::Repo::new("blob-head");
        let c = r.commit("big.txt", &"0123456789\n".repeat(1000), "11,000 bytes");
        let g = r.open();
        let Out::Blob { data, size, .. } = api::blob(&g, &json!({"commit": c.to_string(), "path": "big.txt", "head": 100})).unwrap() else { panic!() };
        assert_eq!((data.len(), size), (100, 11_000));
        let Out::Blob { data, size, .. } = api::blob(&g, &json!({"commit": c.to_string(), "path": "big.txt"})).unwrap() else { panic!() };
        assert_eq!((data.len(), size), (11_000, 11_000));
    }

    #[test]
    fn pull_diff_pages_build_only_their_files() {
        let r = crate::merge::tests::Repo::new("diff-page");
        let a = r.commit("seed.txt", "0\n", "seed");
        for i in 0..5 {
            r.write(&format!("f{i}.txt"), &format!("{i}\n{i}\n"));
        }
        let b = r.commit("seed.txt", "1\n", "five more");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        // Page 2 of 2 per page: the third and fourth paths, of 6; the sums cover every file.
        let d = api::diff_paged(&g, Some(tree(a)), tree(b), Some((2, 2)), true, Whitespace::Shown, None).unwrap();
        assert_eq!(d.total, 6);
        assert_eq!(d.files.iter().map(|f| f["path"].as_str().unwrap()).collect::<Vec<_>>(), ["f2.txt", "f3.txt"]);
        assert_eq!(d.stats, Some((11, 1, false)));
        // No page (perPage 0): no files built, the count and sums still there; past the end: none.
        let d = api::diff_paged(&g, Some(tree(a)), tree(b), Some((0, 0)), true, Whitespace::Shown, None).unwrap();
        assert!(d.files.is_empty() && d.total == 6 && d.stats == Some((11, 1, false)));
        assert!(api::diff_paged(&g, Some(tree(a)), tree(b), Some((10, 2)), false, Whitespace::Shown, None).unwrap().files.is_empty());
    }

    /// One diff budget for compare, commit and pull files: patches (and `hl`) for the first files
    /// until it runs out, every file's header always, and why a patch is left out.
    #[test]
    fn diffs_inline_within_one_budget_and_say_why_not() {
        let r = crate::merge::tests::Repo::new("diff-budget");
        let a = r.commit("seed.rs", "fn seed() {}\n", "seed");
        for i in 0..60 {
            r.write(&format!("src/f{i:02}.rs"), &format!("fn f{i}() {{\n    let x = {i};\n}}\n"));
        }
        r.write("big.txt", &"line\n".repeat(600));
        r.write("Cargo.lock", "# generated\nversion = 3\n");
        r.write("bin.dat", "\0\x01\x02");
        let b = r.commit("seed.rs", "fn seed() { 1 }\n", "sixty files and three left out");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-budget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, HL_WAIT, HlSlots::new(1));
        let f = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
        let files = f["files"].as_array().unwrap();
        assert_eq!((files.len(), &f["totalFiles"], &f["truncated"]), (64, &json!(64), &json!(false)));
        let why = |p: &str| files.iter().find(|x| x["path"] == p).unwrap()["omitted"].clone();
        assert_eq!((why("big.txt"), why("Cargo.lock"), why("bin.dat")), (json!("large"), json!("generated"), json!("binary")));
        // Counts for every file read, patches only inline: 50 files, then "budget".
        assert!(files.iter().all(|x| x["additions"].is_u64() && x["lines"].is_u64()));
        let inline = files.iter().filter(|x| x["omitted"].is_null()).count();
        assert_eq!(inline, 50);
        assert!(files.iter().filter(|x| x["omitted"] == "budget").all(|x| x["patch"].is_null() && x.get("hl").is_none()));
        // Highlighting spends from the same budget: never more files highlighted than inline.
        let highlighted = files.iter().filter(|x| x.get("hl").is_some()).count();
        assert!(highlighted > 0 && highlighted <= inline, "{highlighted} highlighted of {inline} inline");
        assert_eq!((f["additions"].as_u64(), f["statsPartial"].as_bool()), (Some(60 * 3 + 600 + 2 + 1), Some(false)), "a binary file counts no lines");
        // One file on its own: the large one comes inline.
        let one = changed_files(&g, Some(tree(a)), tree(b), Some("big.txt"), Whitespace::Shown, None).unwrap();
        assert_eq!((one["files"].as_array().unwrap().len(), &one["files"][0]["omitted"]), (1, &Value::Null));
        assert!(one["files"][0]["patch"].as_str().is_some_and(|p| p.lines().count() > 600));
        let lock = changed_files(&g, Some(tree(a)), tree(b), Some("Cargo.lock"), Whitespace::Shown, None).unwrap();
        assert!(lock["files"][0]["omitted"].is_null() && lock["files"][0]["patch"].is_string(), "asked for, a lockfile comes");
        // The list stops at its cap and says so.
        let (list, more) = api::tree_changes(&g, Some(tree(a)), tree(b), 10, "copied").unwrap();
        assert_eq!((list.len(), more), (10, true));
        let (list, more) = api::tree_changes(&g, Some(tree(a)), tree(b), 64, "copied").unwrap();
        assert_eq!((list.len(), more), (64, false));
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[test]
    fn hidden_whitespace_lists_a_spacing_only_file_without_a_patch_and_counts_real_changes() {
        let r = crate::merge::tests::Repo::new("diff-whitespace");
        r.write("notes.md", "Low water at noon.\n");
        let a = r.commit("tides.rs", "fn table() {\nlet a = 1;\nlet b = 2;\n}\n", "seed");
        r.write("notes.md", "Low  water at noon.   \n");
        let b = r.commit("tides.rs", "fn table() {\n    let a = 1;\n    let b = 3;\n}\n", "indent, and one change");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let file = |f: &Value, p: &str| f["files"].as_array().unwrap().iter().find(|x| x["path"] == p).unwrap().clone();
        let hidden = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Hidden, None).unwrap();
        let notes = file(&hidden, "notes.md");
        assert_eq!((&notes["omitted"], &notes["patch"], &notes["additions"], &notes["deletions"]), (&json!("whitespace"), &Value::Null, &json!(0), &json!(0)));
        let tides = file(&hidden, "tides.rs");
        assert_eq!((&tides["omitted"], &tides["additions"], &tides["deletions"]), (&Value::Null, &json!(1), &json!(1)));
        assert!(tides["patch"].as_str().is_some_and(|p| p.contains("+    let b = 3;") && p.contains("     let a = 1;")), "{}", tides["patch"]);
        // The same change with whitespace shown: every line, and the spacing-only file's patch.
        let shown = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, None).unwrap();
        let notes = file(&shown, "notes.md");
        assert_eq!((&notes["omitted"], &notes["additions"], &notes["deletions"]), (&Value::Null, &json!(1), &json!(1)));
        let tides = file(&shown, "tides.rs");
        assert_eq!((&tides["additions"], &tides["deletions"]), (&json!(2), &json!(2)));
    }

    /// Blame under its caps: a line that never changed walks the whole history; with room the
    /// answer is gix's own, and past the commit or time cap it stops and says which.
    #[test]
    fn blame_stops_at_its_caps() {
        let r = crate::merge::tests::Repo::new("blame-caps");
        let mut first = None;
        for i in 0..30 {
            let c = r.commit("hot.txt", &format!("stays\nline {i}\n"), &format!("c{i}"));
            first.get_or_insert(c);
        }
        let (g, head, path) = (r.open(), r.head(), "hot.txt".as_bytes().as_bstr());
        let blame = |time, commits| {
            let caps = Caps::new(&g, time, commits);
            let out = caps.blame(&g, path, head, Default::default());
            (out, caps.hit.get(), caps.commits.get())
        };
        let (out, hit, walked) = blame(std::time::Duration::from_secs(60), 1000);
        let out = out.unwrap();
        assert_eq!(hit, None);
        assert!(walked >= 30, "walked {walked}");
        let plain = g.blame_file(path, head, Default::default()).unwrap();
        assert_eq!(format!("{:?}", out.entries), format!("{:?}", plain.entries));
        assert_eq!(out.entries[0].commit_id, first.unwrap(), "line 1 is the first commit's");
        let (out, hit, walked) = blame(std::time::Duration::from_secs(60), 10);
        assert_eq!(hit, Some(Cap::Commits));
        assert!(out.is_err() && walked == 11, "stopped at the 11th commit, walked {walked}");
        let (out, hit, _) = blame(std::time::Duration::ZERO, 1000);
        assert_eq!(hit, Some(Cap::Time));
        assert!(out.is_err());
        let v = blame_capped("hot.txt", Cap::Commits, 50_001, std::time::Duration::from_millis(1500));
        assert_eq!((v["cap"].as_str(), v["commitsTraversed"].as_u64()), (Some("commits"), Some(50_001)));
        assert_eq!(
            v["error"].as_str().unwrap(),
            "Timeout: blame of hot.txt took too long to compute (it walked more than 50000 commits of history). \
             Narrow it: blame a range of lines (ranges=10-20), or a range of commits by starting from an older one (ref=<commit>)."
        );
        let v = blame_capped("hot.txt", Cap::Time, 7, std::time::Duration::from_secs(10));
        assert!(v["error"].as_str().unwrap().contains("(it took longer than 10 s)"), "{v}");
    }

    /// Log and compare under their caps: with room, the answers walks gave before (rev_walk's
    /// order, merge base and counts); past a cap, a 422 that says which and what to do.
    #[test]
    fn log_and_compare_stop_at_their_caps() {
        let r = crate::merge::tests::Repo::new("walk-caps");
        let base = r.commit("a", "0\n", "base");
        for i in 1..20 {
            r.commit("a", &format!("{i}\n"), &format!("main {i}"));
        }
        let main = r.head();
        r.git(&["checkout", "-q", "-b", "side", &base.to_string()]);
        for i in 0..5 {
            r.commit("b", &format!("{i}\n"), &format!("side {i}"));
        }
        r.git(&["merge", "-q", "--no-ff", "-m", "merge", "main"]);
        let side = r.head();
        let g = r.open();
        let json = |out: Out| match out {
            Out::Json(status, v) => (status, v),
            _ => panic!("not json"),
        };
        let long = std::time::Duration::from_secs(60);
        // Log: the same commits in the same order as rev_walk by commit time, hidden excluded.
        let o = json!({"start": [side.to_string()], "hide": [base.to_string()], "limit": 1000});
        let (status, v) = json(api::log_capped(&g, &o, long, 1000).unwrap());
        assert_eq!(status, 200);
        let want: Vec<String> = g
            .rev_walk([side])
            .sorting(gix::revision::walk::Sorting::ByCommitTime(Default::default()))
            .with_hidden([base])
            .all()
            .unwrap()
            .map(|i| i.unwrap().id.to_string())
            .collect();
        let got: Vec<String> = v.as_array().unwrap().iter().map(|c| c["oid"].as_str().unwrap().to_owned()).collect();
        assert_eq!(got, want);
        let deep = json!({"start": [side.to_string()], "limit": 5, "after": want[20]});
        let (status, v) = json(api::log_capped(&g, &deep, long, 10).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert_eq!(
            v["error"].as_str().unwrap(),
            "Timeout: listing this page of history took too long to compute (it walked more than 10 commits of history). \
             Start nearer: list from an older commit (ref=<commit id>) rather than paging deep with after."
        );
        let (status, v) = json(api::log_capped(&g, &deep, std::time::Duration::ZERO, 1000).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("time")));
        // Compare: merge base and counts as before; past the cap, a 422.
        let cfg = Cfg { data: r.dir.join("data"), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP };
        let o = json!({"base": main.to_string(), "head": side.to_string(), "files": false});
        let (status, v) = json(compare_capped(&cfg, &g, &o, long, 1000).unwrap());
        assert_eq!(status, 200);
        assert_eq!((v["mergeBase"].as_str(), v["aheadBy"].as_u64(), v["behindBy"].as_u64()), (Some(main.to_string().as_str()), Some(6), Some(0)));
        let (status, v) = json(compare_capped(&cfg, &g, &o, long, 10).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert!(v["error"].as_str().unwrap().starts_with(&format!("Timeout: comparing {main}...{side} took too long to compute (it walked more than 10 commits")), "{v}");

        // A pull request's diff finds its merge base through the same caps: past them, compare's 422.
        let pr = json!({"base": main.to_string(), "head": side.to_string()});
        let (status, v) = json(api::diff(&cfg, &g, &pr).unwrap());
        assert_eq!((status, v["mergeBase"].as_str()), (200, Some(main.to_string().as_str())), "{v}");
        // Any walk reads the merge, the side's five and main's tip. Past those it varies with the second
        // each commit was made in, so the cap is below them.
        let (status, v) = json(api::diff_with(&cfg, &g, &pr, &|b, h| merge_base_capped(&g, b, h, long, 5)).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert!(v["error"].as_str().unwrap().starts_with(&format!("Timeout: finding the merge base of {main} and {side} took too long")), "{v}");
        assert_eq!(merge_base_capped(&g, main, side, std::time::Duration::ZERO, 1000).unwrap_err()["cap"], "time");
        // A pull's commits: what its head has and its base lacks, or not known past a cap.
        let ahead = compare_capped(&cfg, &g, &json!({"base": main.to_string(), "head": side.to_string(), "files": false}), long, 1000).unwrap();
        let ahead = json(ahead).1["aheadBy"].as_u64().unwrap() as usize;
        assert!(ahead > 0);
        assert_eq!(commits_ahead_capped(&g, main, side, long, 1000).unwrap(), Some(ahead));
        assert_eq!(commits_ahead_capped(&g, main, main, long, 1000).unwrap(), Some(0));
        assert_eq!(commits_ahead_capped(&g, main, side, std::time::Duration::ZERO, 1000).unwrap(), None);
    }

    #[test]
    fn archives_and_blame_refuse_past_their_caps_before_the_work() {
        let r = crate::merge::tests::Repo::new("archive-caps");
        for i in 0..5 {
            r.write(&format!("d/f{i}.txt"), &format!("{i}\n"));
        }
        let c = r.commit("big.txt", &"x".repeat((MAX_BLAME_BYTES + 1) as usize), "files");
        let g = r.open();
        let tree = g.find_commit(c).unwrap().tree_id().unwrap().detach();
        // 7 entries (d, its 5 files, big.txt): within the caps, None.
        assert_eq!(archive_over(&g, tree, 100, 1 << 30).unwrap(), None);
        // Past 3 entries it stops at the 4th: what it read is bounded by the cap, not the tree.
        let v = archive_over(&g, tree, 3, 1 << 30).unwrap().expect("over");
        assert_eq!((v["cap"].as_str(), v["entriesRead"].as_u64()), (Some("entries"), Some(4)));
        let v = archive_over(&g, tree, 100, MAX_BLAME_BYTES).unwrap().expect("over");
        assert_eq!(v["cap"].as_str(), Some("bytes"));
        // Blame refuses a file past MAX_BLAME_BYTES from its header, with no walk.
        let cfg = Cfg { data: r.dir.join("data"), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        let o = json!({"commit": c.to_string(), "path": "big.txt"});
        let Out::Json(422, v) = blame(&cfg, "o/r", &g, &o).unwrap() else { panic!("blame of a big file") };
        assert_eq!((v["cap"].as_str(), v["size"].as_u64()), (Some("size"), Some(MAX_BLAME_BYTES + 1)));
        assert!(v["error"].as_str().unwrap().starts_with("Too large: big.txt"), "{v}");
        let o = json!({"commit": c.to_string(), "path": "d/f1.txt"});
        assert!(matches!(blame(&cfg, "o/r", &g, &o).unwrap(), Out::Json(200, _)));
    }

    #[test]
    fn archives_stream_to_storage_and_read_back_whole() {
        // Built through the forward-only writer (`Forward`, `Upload`) to a gateway that keeps
        // what it is sent: each format must read back with every file, under its prefix.
        let r = crate::merge::tests::Repo::new("archive-stream");
        r.write("docs/a.txt", "alpha\n");
        let c = r.commit("b.txt", &"bravo\n".repeat(10_000), "files");
        let g = r.open();
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = crate::upload_tests::cfg(&url);
        let cfg = Cfg { data: r.dir.join("data"), ..cfg };
        let out = std::env::temp_dir().join(format!("githost-archive-stream-{}", std::process::id()));
        std::fs::create_dir_all(&out).unwrap();
        for (format, list) in [("zip", ["unzip", "-Z1"]), ("tar.gz", ["tar", "-tzf"])] {
            let o = json!({"commit": c.to_string(), "format": format, "prefix": "p"});
            let Out::Json(200, v) = archive(&cfg, "o/r", &g, &o).unwrap() else { panic!("archive {format}") };
            let put = seen.lock().unwrap().iter().rev().find(|(m, _, _)| m == "PUT").cloned().expect("a put");
            assert!(put.1.ends_with(v["key"].as_str().unwrap()), "{} {v}", put.1);
            assert_eq!(put.2.len() as u64, v["bytes"].as_u64().unwrap());
            let file = out.join(format!("a.{format}"));
            std::fs::write(&file, &put.2).unwrap();
            let listed = std::process::Command::new(list[0]).arg(list[1]).arg(&file).output().unwrap();
            assert!(listed.status.success(), "{format}: {}", String::from_utf8_lossy(&listed.stderr));
            let names = String::from_utf8_lossy(&listed.stdout);
            assert!(names.contains("p/docs/a.txt") && names.contains("p/b.txt"), "{format}: {names}");
            if format == "zip" {
                let t = std::process::Command::new("unzip").arg("-tq").arg(&file).output().unwrap();
                assert!(t.status.success(), "zip CRCs: {}", String::from_utf8_lossy(&t.stdout));
            }
        }
        // Nothing was written to the engine's disk but the archive markers.
        assert!(!cfg.data.join("tmp").exists() || std::fs::read_dir(cfg.data.join("tmp")).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&out);
    }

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
