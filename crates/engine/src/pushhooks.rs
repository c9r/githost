//! Push hooks (program project/hooks, notebooks/design.md): what a repository's `.githost/register.ts`
//! hooks see of a push, computed inside the receive-pack call the gateway makes anyway, so a push
//! gains no request. Named `pushhooks` because `hooks` is githost's webhooks.
//!
//! Two answers, each absent when there is nothing to say, so a push to a repository without hooks
//! (or one that matches nothing) carries no extra bytes:
//! - **The change list**, only when the gateway sends the repository's matchers (`x-githost-hooks`):
//!   per pushed branch, the files it changes that some matcher's globs cover, with their status and
//!   blob ids, and the old and new text of those a `content` matcher covers. Bounded: at most
//!   [`PATHS`] changes, [`SIDE`] bytes per side, [`TOTAL`] bytes of text per push, [`BUDGET`] tree
//!   reads. Nothing is ever cut silently: a side left out says why (`omitted`), and a matcher whose
//!   paths were left out is named in `cut`, so the gateway can refuse rather than pass what it
//!   couldn't see (fail closed, design.md).
//! - **`.githost/` on the default branch**, on every push that moves it: whether the push changes
//!   `.githost/`, whether it changes anything else, and if so the new `register.ts` (its TypeScript;
//!   the gateway strips it) and the parsed `config`. That's how a registration is made, before the push's CAS.
use std::collections::HashMap;

use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use gix::objs::{Find, FindExt, FindHeader};
use serde::{Deserialize, Serialize};

use crate::owners::{Budget, glob};

/// Changes reported per push (over every ref), at most; past it the matchers left out are `cut`.
pub const PATHS: usize = 1000;
/// Bytes of one side's text, at most; a larger blob is `omitted: "size"`.
pub const SIDE: u64 = 64 * 1024;
/// Bytes of text over the whole push (both sides of every change), at most.
pub const TOTAL: u64 = 1024 * 1024;
/// Tree reads per push, over every ref; past it the ref's list is incomplete and every matcher is cut.
pub const BUDGET: usize = 20_000;
/// Refs answered per push, at most (as overlap.rs).
pub const REFS: usize = 21;
/// Matchers, and globs per matcher, at most (the gateway refuses a registration past these).
pub const MATCHERS: usize = 64;
pub const GLOBS: usize = 32;
/// Steps of glob matching per push (owners.rs's budgeted matcher) for register.ts's matchers
/// together, and as many for each built-in on its own; past one, the matchers it served are cut.
/// A built-in's own, so register.ts's globs can't spend it: keep-comments still sees an admin's
/// .githost/-only push, the way out of a broken hook.
const GLOB_STEPS: u64 = 2_000_000;
/// `.githost/register.ts`'s size, at most.
pub const REGISTER_MAX: u64 = 128 * 1024;

/// The matchers, as the gateway sends them (`x-githost-hooks`, URI-encoded JSON).
#[derive(Deserialize, Debug, Default)]
pub struct Spec {
    pub m: Vec<MatcherSpec>,
}

#[derive(Deserialize, Debug, Default)]
pub struct MatcherSpec {
    /// Globs from the root (`*` within a segment, `**` across); empty: every path.
    #[serde(default)]
    pub p: Vec<String>,
    /// Wants the old and new text of the paths it covers.
    #[serde(default)]
    pub c: bool,
    /// A built-in (keep-comments): its glob steps are its own, never register.ts's to spend.
    #[serde(default)]
    pub b: bool,
}

impl Spec {
    /// The header's value, checked against the caps (a registration past them is refused when
    /// it's pushed, so this only guards against a bad header).
    pub fn parse(header: &str) -> Result<Spec, String> {
        let text = percent_decode(header)?;
        let spec: Spec = serde_json::from_str(&text).map_err(|e| format!("x-githost-hooks: {e}"))?;
        if spec.m.len() > MATCHERS || spec.m.iter().any(|m| m.p.len() > GLOBS) {
            return Err(format!("x-githost-hooks: at most {MATCHERS} matchers of {GLOBS} globs"));
        }
        Ok(spec)
    }
}

pub(crate) fn percent_decode(s: &str) -> Result<String, String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or("x-githost-hooks: bad escape")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "x-githost-hooks: bad escape")?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "x-githost-hooks: not UTF-8".into())
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Answer {
    /// Per pushed branch with a change any matcher covers (absent: no spec, or nothing matched).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<RefChanges>,
    /// The default branch's `.githost/`, when this push changes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub githost: Option<Githost>,
}

impl Answer {
    pub fn is_empty(&self) -> bool {
        self.refs.is_empty() && self.githost.is_none()
    }
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct RefChanges {
    #[serde(rename = "ref")]
    pub name: String,
    pub changes: Vec<Change>,
    /// Matchers (by index) some of whose paths on this ref were left out (over PATHS, or out of
    /// the tree-read or glob budget). Sorted.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cut: Vec<u16>,
}

#[derive(Serialize, Debug, Default, PartialEq, Clone)]
pub struct Change {
    pub path: String,
    /// `A`, `M`, `D`, or `R` (an exact rename: the same blob deleted at `from` and added here).
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_oid: Option<String>,
    /// The matchers (by index) that cover this path, either side of a rename.
    pub m: Vec<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new: Option<String>,
    /// A side a content matcher wanted and didn't get: `size` (over SIDE), `total` (the push's
    /// TOTAL spent), `unreadable`. A cut: the gateway fails closed on it (design.md).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub omitted: Option<&'static str>,
    /// A side isn't text (a NUL, or not UTF-8): no text for it, and not a cut.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Githost {
    /// The default branch.
    #[serde(rename = "ref")]
    pub name: String,
    /// The new `.githost` tree's id; absent: the push removes `.githost/`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// Whether the push changes anything outside `.githost/` too (a `.githost/`-only push by an
    /// admin skips today's hooks: the way out of a broken one).
    pub outside: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub register: Option<Register>,
    /// `.githost/config`, parsed (config.rs); absent: no config file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Register {
    /// `.githost/register.ts`'s blob id.
    pub oid: String,
    /// Its source (TypeScript); absent with `error`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A database that answers objects and their headers (sizes without inflating).
pub trait Db: Find + FindHeader + Copy {}
impl<T: Find + FindHeader + Copy> Db for T {}

/// One pushed ref: its name, old and new tips (None: zero), and the default branch's tip when the
/// ref is a new branch (what its changes are compared against).
pub struct Want {
    pub name: String,
    pub old: Option<ObjectId>,
    pub new: ObjectId,
}

/// Which refs get a change list: branches being created or updated (not deleted), not the merge
/// queue's, at most REFS. A new branch is compared against the default branch's tip (`head`).
pub fn wants(commands: &[(String, String, String)], head: Option<(&str, ObjectId)>) -> Vec<Want> {
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    let mut out = Vec::new();
    for (name, old, new) in commands {
        if out.len() >= REFS {
            break;
        }
        let Some(b) = name.strip_prefix("refs/heads/") else { continue };
        if b.starts_with("gh-readonly-queue/") || zero(new) {
            continue;
        }
        let Ok(new) = ObjectId::from_hex(new.as_bytes()) else { continue };
        let old = if zero(old) { head.filter(|(h, _)| *h != name).map(|(_, t)| t) } else { ObjectId::from_hex(old.as_bytes()).ok() };
        out.push(Want { name: name.clone(), old, new });
    }
    out
}

/// The change lists for `wants`, under `spec`'s matchers.
pub fn changes(db: impl Db, spec: &Spec, wants: Vec<Want>) -> Vec<RefChanges> {
    walk(db, spec, wants).0
}

/// [`changes`], and the trees it read.
fn walk(db: impl Db, spec: &Spec, wants: Vec<Want>) -> (Vec<RefChanges>, usize) {
    // Slot 0: register.ts's matchers, shared; slot 1 + i: built-in i's own.
    let globs = (0..=spec.m.len()).map(|_| Budget::new(GLOB_STEPS)).collect();
    let mut st = State { budget: BUDGET, glob: globs, paths: 0, text: 0 };
    let all: Vec<u16> = (0..spec.m.len() as u16).collect();
    let mut out = Vec::new();
    for w in wants {
        let mut walk = Walk { db, spec, st: &mut st, out: Vec::new(), added: HashMap::new(), gone: 0, cut: Vec::new() };
        let ok = (|| -> Option<()> {
            let new = walk.root(w.new)?;
            let old = match w.old {
                Some(o) => Some(walk.root(o)?),
                None => None,
            };
            walk.diff(&mut BString::default(), old, Some(new))
        })();
        let mut cut = walk.cut;
        if ok.is_none() {
            cut = all.clone();
        }
        let spent = |i: usize| walk.st.glob[slot(spec, i)].spent();
        cut.extend((0..spec.m.len()).filter(|&i| spent(i)).map(|i| i as u16));
        let mut list = renames(walk.out, &walk.added);
        content(db, spec, &mut list, walk.st);
        cut.sort_unstable();
        cut.dedup();
        if !list.is_empty() || !cut.is_empty() {
            out.push(RefChanges { name: w.name, changes: list, cut });
        }
    }
    (out, BUDGET - st.budget)
}

struct State {
    budget: usize,
    /// Glob budgets: [`slot`]'s.
    glob: Vec<Budget>,
    /// Changes reported so far, over every ref.
    paths: usize,
    /// Text bytes included so far, over every ref.
    text: u64,
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);

struct Walk<'a, D> {
    db: D,
    spec: &'a Spec,
    st: &'a mut State,
    out: Vec<Change>,
    /// Every file this ref adds, matched or not (blob → path): a deletion of the same blob is a
    /// rename. At most PATHS * 4 remembered.
    added: HashMap<ObjectId, String>,
    /// Deletions no matcher covers, kept aside for renames: at most PATHS * 4, as `added`.
    gone: usize,
    cut: Vec<u16>,
}

impl<D: Db> Walk<'_, D> {
    fn root(&mut self, commit: ObjectId) -> Option<ObjectId> {
        let mut buf = Vec::new();
        self.db.find_commit(&commit, &mut buf).ok().map(|c| c.tree())
    }

    fn tree(&mut self, id: Option<ObjectId>) -> Option<Vec<Entry>> {
        let Some(id) = id else { return Some(Vec::new()) };
        if self.st.budget == 0 {
            return None;
        }
        self.st.budget -= 1;
        let mut buf = Vec::new();
        let t = self.db.find_tree(&id, &mut buf).ok()?;
        Some(t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect())
    }

    /// Whether matcher `i` can still learn anything from the walk: every one before the cap, and
    /// past it only one not yet cut (the walk past the cap only finds which matchers lost paths).
    fn live(&self, i: usize) -> bool {
        self.st.paths < PATHS || !self.cut.contains(&(i as u16))
    }

    /// Past the cap with every matcher cut: nothing left to find, so the walk stops. Past its own
    /// cap a walk is otherwise work that grows with the push (2,985 deletions took 32 s).
    fn done(&self) -> bool {
        self.st.paths >= PATHS && (0..self.spec.m.len()).all(|i| !self.live(i))
    }

    /// Whether a live matcher could cover a path under directory `dir` (its literal prefix agrees).
    fn could_match(&self, dir: &str) -> bool {
        self.spec.m.iter().enumerate().any(|(i, m)| self.live(i) && (m.p.is_empty() || m.p.iter().any(|g| prefix_agrees(g, dir))))
    }

    fn matchers(&mut self, path: &str) -> Vec<u16> {
        let mut out = Vec::new();
        for (i, m) in self.spec.m.iter().enumerate() {
            if !self.live(i) {
                continue;
            }
            let b = &mut self.st.glob[slot(self.spec, i)];
            if m.p.is_empty() || m.p.iter().any(|g| glob(g.trim_start_matches('/'), path, b)) {
                out.push(i as u16);
            }
        }
        out
    }

    fn file(&mut self, path: &BString, status: &'static str, old: Option<ObjectId>, new: Option<ObjectId>) {
        let p = path.to_str_lossy().into_owned();
        if let (Some(n), None) = (new, old) {
            if self.added.len() < PATHS * 4 {
                self.added.insert(n, p.clone());
            }
        }
        let m = self.matchers(&p);
        if m.is_empty() && status != "D" {
            return;
        }
        if m.is_empty() {
            if self.gone >= PATHS * 4 {
                return;
            }
            self.gone += 1;
        }
        if !m.is_empty() && self.st.paths >= PATHS {
            self.cut.extend(m);
            return;
        }
        // An unmatched deletion is kept aside for a rename whose new side a matcher covers; it
        // doesn't count toward PATHS unless it becomes one (renames()).
        if !m.is_empty() {
            self.st.paths += 1;
        }
        self.out.push(Change { path: p, status, old_oid: old.map(|o| o.to_string()), new_oid: new.map(|o| o.to_string()), m, ..Default::default() });
    }

    /// The files under `prefix` that differ between `old` and `new` (trees; None: absent).
    fn diff(&mut self, prefix: &mut BString, old: Option<ObjectId>, new: Option<ObjectId>) -> Option<()> {
        if old == new {
            return Some(());
        }
        if !prefix.is_empty() && !self.could_match(&prefix.to_str_lossy()) {
            return Some(());
        }
        let o = self.tree(old)?;
        let n = self.tree(new)?;
        let mut names: Vec<&BString> = o.iter().chain(n.iter()).map(|e| &e.0).collect();
        names.sort();
        names.dedup();
        let find = |t: &[Entry], name: &BString| t.iter().find(|e| &e.0 == name).map(|e| (e.1, e.2));
        for name in names {
            if self.done() {
                return Some(());
            }
            let (oe, ne) = (find(&o, name), find(&n, name));
            if oe == ne {
                continue;
            }
            let at = prefix.len();
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            let sub = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            let leaf = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| !m.is_tree()).map(|(_, id)| id);
            match (leaf(oe), leaf(ne)) {
                (Some(a), Some(b)) => self.file(prefix, "M", Some(a), Some(b)),
                (Some(a), None) => self.file(prefix, "D", Some(a), None),
                (None, Some(b)) => self.file(prefix, "A", None, Some(b)),
                (None, None) => {}
            }
            let (os, ns) = (sub(oe), sub(ne));
            if os.is_some() || ns.is_some() {
                self.diff(prefix, os, ns)?;
            }
            prefix.truncate(at);
        }
        Some(())
    }
}

/// Matcher `i`'s glob budget: its own for a built-in, else the one register.ts's matchers share.
fn slot(spec: &Spec, i: usize) -> usize {
    if spec.m[i].b { 1 + i } else { 0 }
}

/// A glob's literal start (up to its first wildcard segment) and a directory agree: one is a
/// prefix of the other, segment by segment, so the glob may cover something under the directory.
fn prefix_agrees(g: &str, dir: &str) -> bool {
    let lit = g.trim_start_matches('/').split('/').take_while(|s| !s.contains(['*', '?']));
    lit.zip(dir.split('/')).all(|(a, b)| a == b)
}

/// Pair deletions with additions of the same blob (exact renames), then drop the deletions no
/// matcher covers that didn't become a matched rename.
fn renames(list: Vec<Change>, added: &HashMap<ObjectId, String>) -> Vec<Change> {
    let mut gone: HashMap<String, Change> = HashMap::new();
    for c in &list {
        if c.status == "D" {
            if let Some(id) = &c.old_oid {
                gone.entry(id.clone()).or_insert_with(|| c.clone());
            }
        }
    }
    let mut taken = std::collections::HashSet::new();
    let mut out = Vec::new();
    for mut c in list {
        match c.status {
            "A" => {
                let id = c.new_oid.clone().unwrap_or_default();
                if let Some(d) = gone.get(&id).filter(|_| !taken.contains(&id)) {
                    taken.insert(id);
                    c.status = "R";
                    c.from = Some(d.path.clone());
                    c.old_oid = d.old_oid.clone();
                    c.m.extend(d.m.iter().copied());
                    c.m.sort_unstable();
                    c.m.dedup();
                }
                if !c.m.is_empty() {
                    out.push(c);
                }
            }
            "D" => {
                let id = c.old_oid.clone().unwrap_or_default();
                // Renamed to an unmatched path: still a rename, reported from the old side.
                let moved = ObjectId::from_hex(id.as_bytes()).ok().and_then(|o| added.get(&o)).filter(|to| *to != &c.path && !gone_to_matched(&out, &id));
                if let Some(to) = moved {
                    if c.m.is_empty() {
                        continue;
                    }
                    c.status = "R";
                    c.from = Some(std::mem::replace(&mut c.path, to.clone()));
                    c.new_oid = Some(id);
                    out.push(c);
                } else if !c.m.is_empty() {
                    out.push(c);
                }
            }
            _ => out.push(c),
        }
    }
    // A deletion whose blob a matched addition took is that addition's `R` now.
    let renamed: std::collections::HashSet<String> = out.iter().filter(|c| c.status == "R").filter_map(|c| c.from.clone()).collect();
    out.retain(|c| !(c.status == "D" && renamed.contains(&c.path)));
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out.dedup_by(|a, b| a.path == b.path && a.status == b.status && a.from == b.from);
    out
}

fn gone_to_matched(out: &[Change], id: &str) -> bool {
    out.iter().any(|c| c.status == "R" && c.old_oid.as_deref() == Some(id))
}

/// Fill in the old and new text of the changes a content matcher covers, modifications first, in
/// path order, within SIDE and the push's TOTAL. A deletion's text is never read: what a hook
/// judges is what the push leaves, and a push deleting thousands of files would otherwise read
/// every one of them up to TOTAL.
fn content(db: impl Db, spec: &Spec, list: &mut [Change], st: &mut State) {
    let wants = |c: &Change| c.status != "D" && c.m.iter().any(|&i| spec.m.get(i as usize).is_some_and(|m| m.c));
    let mut order: Vec<usize> = (0..list.len()).filter(|&i| wants(&list[i])).collect();
    order.sort_by_key(|&i| (list[i].status == "A", list[i].path.clone()));
    for i in order {
        let c = &mut list[i];
        for old_side in [true, false] {
            let id = if old_side { &c.old_oid } else { &c.new_oid };
            // A rename's sides are the same blob: one read, both sides.
            if !old_side && c.status == "R" {
                c.new = c.old.clone();
                break;
            }
            let Some(id) = id.as_ref().and_then(|s| ObjectId::from_hex(s.as_bytes()).ok()) else { continue };
            match text(db, &id, st) {
                Ok(t) => {
                    if old_side {
                        c.old = Some(t);
                    } else {
                        c.new = Some(t);
                    }
                }
                Err("binary") => c.binary = true,
                Err(why) => {
                    c.omitted.get_or_insert(why);
                }
            }
        }
    }
}

fn text(db: impl Db, id: &ObjectId, st: &mut State) -> Result<String, &'static str> {
    let h = db.try_header(id).ok().flatten().ok_or("unreadable")?;
    if h.size > SIDE {
        return Err("size");
    }
    if st.text + h.size > TOTAL {
        return Err("total");
    }
    let mut buf = Vec::new();
    let blob = db.find_blob(id, &mut buf).map_err(|_| "unreadable")?;
    if blob.data.contains(&0) {
        return Err("binary");
    }
    let s = std::str::from_utf8(blob.data).map_err(|_| "binary")?.to_owned();
    st.text += h.size;
    Ok(s)
}

/// `.githost/` on the default branch: what this push (`old` → `new`, either None for a creation or
/// deletion of the branch) does to it, if it changes it.
pub fn githost(db: impl Db, name: &str, old: Option<ObjectId>, new: Option<ObjectId>) -> Option<Githost> {
    let mut buf = Vec::new();
    let mut root = |c: Option<ObjectId>| -> Option<Vec<Entry>> {
        let Some(c) = c else { return Some(Vec::new()) };
        let tree = db.find_commit(&c, &mut buf).ok()?.tree();
        let t = db.find_tree(&tree, &mut buf).ok()?;
        Some(t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect())
    };
    let (o, n) = (root(old)?, root(new)?);
    let dot = |t: &[Entry]| t.iter().find(|e| e.0 == ".githost" && e.1.is_tree()).map(|e| e.2);
    let (od, nd) = (dot(&o), dot(&n));
    if od == nd {
        return None;
    }
    let rest = |t: &[Entry]| t.iter().filter(|e| e.0 != ".githost").cloned().collect::<Vec<_>>();
    let outside = rest(&o) != rest(&n);
    let mut out = Githost { name: name.to_owned(), tree: nd.map(|t| t.to_string()), outside, ..Default::default() };
    let Some(nd) = nd else { return Some(out) };
    let Ok(t) = db.find_tree(&nd, &mut buf) else { return Some(out) };
    let entries: Vec<Entry> = t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect();
    let blob = |name: &str| entries.iter().find(|e| e.0 == name && e.1.is_blob()).map(|e| e.2);
    if let Some(id) = blob("register.ts") {
        out.register = Some(register(db, id));
    }
    if let Some(id) = blob("config") {
        let mut b = Vec::new();
        out.config = Some(match db.find_blob(&id, &mut b) {
            Ok(c) if c.data.len() <= 64 * 1024 => match std::str::from_utf8(c.data) {
                Ok(s) => crate::config::parse(s),
                Err(_) => serde_json::json!({"error": "not UTF-8 text"}),
            },
            Ok(_) => serde_json::json!({"error": "over 64 KiB"}),
            Err(e) => serde_json::json!({"error": e.to_string()}),
        });
    }
    Some(out)
}

fn register(db: impl Db, id: ObjectId) -> Register {
    let mut r = Register { oid: id.to_string(), ..Default::default() };
    let size = db.try_header(&id).ok().flatten().map(|h| h.size);
    if size.is_none_or(|s| s > REGISTER_MAX) {
        r.error = Some(format!("register.ts is over {} KiB; keep it to one file within that", REGISTER_MAX / 1024));
        return r;
    }
    let mut buf = Vec::new();
    match db.find_blob(&id, &mut buf).map_err(|e| e.to_string()).and_then(|b| String::from_utf8(b.data.to_vec()).map_err(|_| "register.ts is not UTF-8 text".to_owned())) {
        Ok(src) => r.source = Some(src),
        Err(e) => r.error = Some(e),
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;
    use crate::protect::Both;

    fn spec(m: &[(&[&str], bool)]) -> Spec {
        Spec { m: m.iter().map(|(p, c)| MatcherSpec { p: p.iter().map(|s| s.to_string()).collect(), c: *c, b: false }).collect() }
    }
    fn run(r: &Repo, s: &Spec, name: &str, old: Option<ObjectId>, new: ObjectId) -> Vec<RefChanges> {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        changes(Both { live: &live, new: None }, s, vec![Want { name: name.into(), old, new }])
    }
    fn brief(c: &[Change]) -> Vec<String> {
        c.iter().map(|c| format!("{} {}{}", c.status, c.from.as_ref().map(|f| format!("{f} -> ")).unwrap_or_default(), c.path)).collect()
    }

    #[test]
    fn matched_paths_with_status_and_content() {
        let r = Repo::new("pushhooks-basic");
        r.write("issues/1.md", "one\n");
        r.write("issues/2.md", "two\n");
        r.write("src/a.ts", "a");
        let base = r.commit("README.md", "hi", "base");
        r.git(&["rm", "-q", "issues/1.md"]);
        r.write("issues/2.md", "two, edited\n");
        r.write("issues/3.md", "three\n");
        r.write("src/a.ts", "a2");
        let next = r.commit("src/b.ts", "b", "next");
        let s = spec(&[(&["issues/**"], false), (&["issues/2.md"], true)]);
        let got = run(&r, &s, "refs/heads/main", Some(base), next);
        assert_eq!(got.len(), 1);
        assert_eq!(brief(&got[0].changes), ["D issues/1.md", "M issues/2.md", "A issues/3.md"]);
        assert!(got[0].cut.is_empty());
        let two = &got[0].changes[1];
        assert_eq!(two.m, [0, 1]);
        assert_eq!((two.old.as_deref(), two.new.as_deref()), (Some("two\n"), Some("two, edited\n")));
        assert!(got[0].changes[0].old.is_none(), "no content matcher covers issues/1.md");
        // Nothing matched: nothing at all.
        let none = run(&r, &spec(&[(&["docs/**"], true)]), "refs/heads/main", Some(base), next);
        assert!(none.is_empty());
        // A new branch with no default tip: every file is an addition.
        let first = run(&r, &spec(&[(&[], false)]), "refs/heads/main", None, base);
        assert_eq!(brief(&first[0].changes), ["A README.md", "A issues/1.md", "A issues/2.md", "A src/a.ts"]);
    }

    #[test]
    fn renames_and_omissions() {
        let r = Repo::new("pushhooks-rename");
        r.write("issues/a/1.md", "keep me\n");
        r.write("big.txt", &"x".repeat(SIDE as usize + 1));
        r.write("bin.dat", "a\0b");
        let base = r.commit("x", "0", "base");
        r.git(&["rm", "-q", "issues/a/1.md"]);
        r.write("issues/b/1.md", "keep me\n");
        r.write("big.txt", &"y".repeat(SIDE as usize + 1));
        r.write("bin.dat", "c\0d");
        let next = r.commit("x", "1", "move");
        let got = run(&r, &spec(&[(&["issues/**"], false), (&["*.txt", "*.dat"], true)]), "refs/heads/b", Some(base), next);
        assert_eq!(brief(&got[0].changes), ["M big.txt", "M bin.dat", "R issues/a/1.md -> issues/b/1.md"]);
        assert_eq!(got[0].changes[0].omitted, Some("size"));
        assert_eq!((got[0].changes[1].omitted, got[0].changes[1].binary), (None, true), "binary is no cut");
        // Moved out of the matched place: reported as a rename from it.
        r.git(&["rm", "-q", "issues/b/1.md"]);
        r.write("archive.md", "keep me\n");
        let out = r.commit("x", "2", "out");
        let got = run(&r, &spec(&[(&["issues/**"], false)]), "refs/heads/b", Some(next), out);
        assert_eq!(brief(&got[0].changes), ["R issues/b/1.md -> archive.md"]);
    }

    #[test]
    fn over_the_caps_names_the_matchers_cut() {
        let r = Repo::new("pushhooks-cap");
        let base = r.commit("a", "0", "base");
        for i in 0..PATHS + 3 {
            r.write(&format!("d/f{i:04}"), "1");
        }
        r.write("x", "1");
        let big = r.commit("a", "1", "many");
        let got = run(&r, &spec(&[(&["d/**"], false), (&["a"], false), (&["e/**"], false), (&["x"], false)]), "refs/heads/b", Some(base), big);
        assert_eq!(got[0].changes.len(), PATHS);
        assert_eq!(got[0].changes[0].path, "a");
        assert_eq!(got[0].cut, [0, 3], "d/** and x lost paths (walked after the cap); a was reported; e/** had none");
    }

    #[test]
    fn a_push_past_the_cap_stops_walking_and_reads_no_deleted_text() {
        // githost/program's noHomePaths (`**`, content, partial) against a push deleting 2,985
        // files walked every directory past the 1,000-path cap and read each deletion's text.
        const DIRS: usize = 100;
        let r = Repo::new("pushhooks-deletions");
        for d in 0..DIRS {
            for f in 0..20 {
                r.write(&format!("d{d:03}/f{f:02}"), &format!("{d} {f}\n"));
            }
        }
        let base = r.commit("keep", "0", "base");
        r.git(&["rm", "-rq", "."]);
        let gone = r.commit("keep", "1", "delete");
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let reads = |s: &Spec| {
            let want = vec![Want { name: "refs/heads/main".into(), old: Some(base), new: gone }];
            walk(Both { live: &live, new: None }, s, want)
        };
        // Past the cap every matcher is cut: the walk stops at the next directory, not the last.
        let (got, n) = reads(&spec(&[(&["**"], true)]));
        assert_eq!(got[0].changes.len(), PATHS);
        assert_eq!(got[0].cut, [0]);
        assert!(got[0].changes.iter().all(|c| c.status == "D" && c.old.is_none() && c.omitted.is_none()), "no deletion's text is read");
        // The two commits' root trees, then one tree per directory until the cap: 1,000 paths
        // are 50 directories of 20, and the 51st holds the first path past it.
        assert_eq!(n, 2 + PATHS / 20 + 1, "trees read");
        // A matcher still uncut past the cap walks only where it could match: none of the d*.
        let (got, n) = reads(&spec(&[(&["**"], false), (&["zz/**"], false)]));
        assert_eq!(got[0].cut, [0], "zz/** saw nothing to lose");
        assert_eq!(n, 2 + PATHS / 20 + 1, "trees read with a narrow matcher live");
        // Deletions no matcher covers, kept for renames, are bounded as additions are.
        let (got, n) = reads(&spec(&[(&["**/*.md"], false)]));
        assert!(got.is_empty());
        assert_eq!(n, 2 + DIRS, "a matcher with no literal prefix looks everywhere, within BUDGET");
    }

    #[test]
    fn a_hooks_globs_cannot_spend_a_builtins_budget() {
        // register.ts's globs are a repository admin's; keep-comments (the gateway sends it last)
        // must still see an admin's .githost/-only push, the way out of a broken hook.
        let r = Repo::new("pushhooks-glob-budget");
        let base = r.commit("README.md", "hi", "base");
        let fix = r.commit(".githost/register.ts", "export function register(on) {}", "fix");
        let hostile: Vec<String> = (0..GLOBS).map(|i| format!("{}Z{i}", "**?".repeat(10))).collect();
        let hostile: Vec<&str> = hostile.iter().map(|s| s.as_str()).collect();
        let mut s = spec(&[(&hostile, false), (&["**/issues/**"], false)]);
        s.m[1].b = true;
        let t = std::time::Instant::now();
        let got = run(&r, &s, "refs/heads/main", Some(base), fix);
        eprintln!("hostile globs: {:?}", t.elapsed());
        let cut = got.first().map(|g| g.cut.clone()).unwrap_or_default();
        assert_eq!(cut, [0], "register.ts's matcher is cut, keep-comments isn't");
    }

    #[test]
    fn githost_changes_on_the_default_branch() {
        let r = Repo::new("pushhooks-githost");
        let base = r.commit("a.md", "a", "base");
        r.write(".githost/config", "status: STATUS.md\nbuiltins:\n  keep-comments: [\"**/issues/**\"]\n");
        let only = r.commit(".githost/register.ts", "export function register(on: any): void { on(\"push\", (_$: unknown, e: { ref: string }) => undefined); }\n", "hooks");
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        let g = githost(db, "refs/heads/main", Some(base), Some(only)).unwrap();
        assert!(!g.outside);
        let reg = g.register.unwrap();
        assert!(reg.error.is_none(), "{:?}", reg.error);
        assert!(reg.source.unwrap().starts_with("export function register(on: any)"));
        assert_eq!(g.config.unwrap()["builtins"]["keep-comments"][0], "**/issues/**");
        let both = r.commit("b.md", "b", "other");
        assert!(githost(db, "refs/heads/main", Some(only), Some(both)).is_none(), "unchanged .githost/: nothing");
        r.write(".githost/register.ts", &"x".repeat(REGISTER_MAX as usize + 1));
        let big = r.commit("c.md", "c", "too big");
        let g = githost(db, "refs/heads/main", Some(both), Some(big)).unwrap();
        assert!(g.outside);
        assert!(g.register.unwrap().error.unwrap().contains("register.ts is over 128 KiB"));
    }

    #[test]
    fn which_refs_and_prefixes() {
        let id = |c: char| c.to_string().repeat(40);
        let z = "0".repeat(40);
        let head = ObjectId::from_hex(id('a').as_bytes()).unwrap();
        let cmds: Vec<(String, String, String)> = [
            ("refs/heads/main", id('b'), id('c')),
            ("refs/heads/topic", z.clone(), id('c')),
            ("refs/heads/gh-readonly-queue/main/pr-1", z.clone(), id('c')),
            ("refs/heads/gone", id('b'), z.clone()),
            ("refs/tags/v1", z.clone(), id('c')),
        ]
        .into_iter()
        .map(|(n, o, w)| (n.to_owned(), o, w))
        .collect();
        let w = wants(&cmds, Some(("refs/heads/main", head)));
        assert_eq!(w.iter().map(|w| w.name.as_str()).collect::<Vec<_>>(), ["refs/heads/main", "refs/heads/topic"]);
        assert_eq!(w[1].old, Some(head), "a new branch against the default tip");
        assert!(prefix_agrees("issues/**", "issues") && prefix_agrees("issues/**", "issues/a"));
        assert!(prefix_agrees("**/issues/**", "src") && !prefix_agrees("issues/**", "src"));
        assert!(prefix_agrees("a/b/c.md", "a") && !prefix_agrees("a/b/c.md", "a/c"));
    }

    #[test]
    fn spec_from_the_header() {
        let s = Spec::parse("%7B%22m%22%3A%5B%7B%22p%22%3A%5B%22issues%2F**%22%5D%2C%22c%22%3Atrue%7D%5D%7D").unwrap();
        assert_eq!(s.m[0].p, ["issues/**"]);
        assert!(s.m[0].c);
        assert!(Spec::parse("%ZZ").is_err());
    }
}
