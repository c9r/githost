//! Objects made one at a time, for GitHub's git database API (`POST /repos/{o}/{r}/git/blobs`,
//! `trees`, `commits`, `tags`), and what a ref may be pointed at (`POST /git/refs`).
//!
//! - `make`: `{write, key, api, object, tips?, strangers?}` → `{oid, kind, pack, names, value}`. Writes the
//!   object, and for a tree the subtrees and the inline blobs under it, as one undeltified pack under
//!   `key`, the way a merge stores its own. `pack` is null, and nothing is stored, when every object
//!   was here already. `value` is the object as the API shows it. Everything it names must be here
//!   and of the right kind, as a push's objects must, else 422. `names` are the ids it names
//!   directly: what holding this one holds too.
//! - `reach`: `{oid, tips, old?}` → `{kind, known, forward}`: whether `oid` is a commit one of
//!   `tips` reaches, and whether moving a ref there from `old` only adds to it.
//!
//! `unreadable`: listed packs a reader mayn't be given (the Repo DO's marked ones). What a request
//! names by id that only they hold is answered as not stored, so naming an id tells nobody whether
//! such a pack holds it; and what it sends that only they hold is stored again, never left to them.
//! `fence` in the code below: the view over every other listed pack. `lent`: in a fork, packs borrowed
//! from a repository its writer can't read, fenced out too, but for what the fork's own last scan
//! found reachable (`reach`, readable.rs): its own history, which a parent it can't read also holds.
//!
//! `strangers` (and `oid` in `reach`) are ids the caller isn't known to reach. A repository's packs
//! can hold commits that are none of its own: a fork lists its parent's packs, and a rewrite hasn't
//! always run. So a commit no tip reaches is answered exactly as one that isn't stored.

use std::collections::{HashMap, HashSet};

use base64::Engine as _;
use githost_commit::Obj;
use gix::ObjectId;
use gix::bstr::BString;
use gix::objs::tree::{Editor, EntryKind};
use gix::objs::{Kind, WriteTo};
use serde::Deserialize;
use serde_json::{Value, json};

use super::api::{self, Out};
use super::readable::Judge;
use super::{Cfg, Res};

const SHA1: gix::hash::Kind = gix::hash::Kind::Sha1;

/// Entries in one `POST git/trees`, at most.
const MAX_ENTRIES: usize = 100_000;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Ask {
    Blob { content: String, encoding: Encoding },
    Tree { base: Option<String>, entries: Vec<Entry> },
    Commit { tree: String, parents: Vec<String>, author: Who, committer: Who, message: String, signature: Option<String> },
    Tag { tag: String, object: String, target: String, tagger: Who, message: String },
}

#[derive(Deserialize, Clone, Copy)]
enum Encoding {
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "base64")]
    Base64,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    /// Absent with no `sha` and no `content`: the path is taken out.
    mode: Option<String>,
    sha: Option<String>,
    content: Option<String>,
}

#[derive(Deserialize)]
struct Who {
    name: String,
    email: String,
    /// Seconds since the epoch, and the zone's offset in seconds.
    time: i64,
    #[serde(default)]
    offset: i32,
}

impl Who {
    fn signature(self) -> Result<gix::actor::Signature, String> {
        let clean = |s: &str| !s.contains(['<', '>', '\n', '\0']);
        if self.name.trim().is_empty() || !clean(&self.name) || !clean(&self.email) {
            return Err("a name and an email are needed, with no <, > or line break in them".into());
        }
        Ok(gix::actor::Signature { name: self.name.trim().into(), email: self.email.trim().into(), time: gix::date::Time::new(self.time, self.offset) })
    }
}

/// What a request asked for that can't be: a 422 with its reason, never a retry.
enum Fail {
    Refused(String),
    Broken(Box<dyn std::error::Error + Send + Sync>),
}

impl<E: Into<Box<dyn std::error::Error + Send + Sync>>> From<E> for Fail {
    fn from(e: E) -> Self {
        Fail::Broken(e.into())
    }
}

type Made<T> = Result<T, Fail>;

fn refused<T>(why: impl Into<String>) -> Made<T> {
    Err(Fail::Refused(why.into()))
}

fn id_of(hex: &str, what: &str) -> Made<ObjectId> {
    match ObjectId::from_hex(hex.as_bytes()) {
        Ok(id) if id.kind() == SHA1 => Ok(id),
        _ => refused(format!("{what} must be a 40-character object id")),
    }
}

fn kind_of(g: &gix::Repository, id: ObjectId) -> Res<Option<Kind>> {
    Ok(g.try_find_header(id)?.map(|h| h.kind()))
}

/// What may be read here: everything `g` holds, or with a `fence`, what it holds too, and of what
/// only `lent` packs add (`wider`: the view with them), what the fork's last scan reached (`reach`).
#[derive(Clone, Copy)]
struct Here<'a> {
    g: &'a gix::Repository,
    fence: Option<&'a gix::Repository>,
    lent: Option<(&'a gix::Repository, &'a Judge)>,
}

impl Here<'_> {
    fn has(self, id: ObjectId) -> bool {
        match self.fence {
            None => self.g.has_object(id),
            Some(f) => f.has_object(id) || self.lent.is_some_and(|(wider, reach)| wider.has_object(id) && reach.holds(&id)),
        }
    }

    /// The kind of an object named by id; None for one not stored, or held only where no reader may look.
    fn kind_of(self, id: ObjectId) -> Res<Option<Kind>> {
        if self.fence.is_some() && !self.has(id) {
            return Ok(None);
        }
        kind_of(self.g, id)
    }
}

/// The objects a request makes, each once, those stored already left out.
#[derive(Default)]
struct Fresh {
    objects: Vec<Obj>,
    seen: HashSet<ObjectId>,
}

impl Fresh {
    fn add(&mut self, here: Here<'_>, kind: Kind, data: Vec<u8>) -> Res<ObjectId> {
        let id = gix::objs::compute_hash(SHA1, kind, &data)?;
        if self.seen.insert(id) && !here.has(id) {
            self.objects.push(Obj { kind, data, id });
        }
        Ok(id)
    }
}

fn bytes_of(o: &impl WriteTo) -> Res<Vec<u8>> {
    let mut out = Vec::new();
    o.write_to(&mut out)?;
    Ok(out)
}

/// The components of a tree entry's path, each a name git would check out.
fn components(path: &str) -> Made<Vec<BString>> {
    let opts = gix::validate::path::component::Options { protect_windows: false, protect_hfs: true, protect_ntfs: true };
    path.split('/')
        .map(|c| match gix::validate::path::component(c.into(), None, opts) {
            Ok(c) => Ok(c.to_owned()),
            Err(_) => refused(format!("tree.path contains a malformed path component: {path}")),
        })
        .collect()
}

fn mode_of(mode: &str) -> Option<EntryKind> {
    Some(match mode {
        "100644" => EntryKind::Blob,
        "100755" => EntryKind::BlobExecutable,
        "120000" => EntryKind::Link,
        "040000" | "40000" => EntryKind::Tree,
        "160000" => EntryKind::Commit,
        _ => return None,
    })
}

/// A tree from `base` with `entries` laid over it: a path's entry replaced, or taken out when it has
/// neither `sha` nor `content`. Nested paths make the trees on their way.
fn tree(here: Here<'_>, base: Option<String>, entries: Vec<Entry>, unknown: Option<ObjectId>, fresh: &mut Fresh) -> Made<(ObjectId, Vec<ObjectId>)> {
    if entries.len() > MAX_ENTRIES {
        return refused(format!("at most {MAX_ENTRIES} entries in one tree request"));
    }
    let mut names = Vec::new();
    let root = match &base {
        None => gix::objs::Tree::empty(),
        Some(b) => {
            let id = id_of(b, "base_tree")?;
            // GitHub takes a commit here too, as its tree.
            let g = here.g;
            let found = match g.try_find_object(id)? {
                Some(o) if unknown != Some(id) && here.has(id) && matches!(o.kind, Kind::Tree | Kind::Commit) => o.peel_to_tree().ok(),
                _ => None,
            };
            let Some(t) = found else {
                return refused("base_tree is not a valid tree");
            };
            names.push(t.id);
            gix::objs::Tree::from(t.decode()?)
        }
    };
    let mut kinds: HashMap<ObjectId, Option<Kind>> = HashMap::new();
    let mut editor = Editor::new(root, &here.g.objects, SHA1);
    for e in entries {
        let at = components(&e.path)?;
        if e.sha.is_none() && e.content.is_none() {
            editor.remove(at)?;
            continue;
        }
        let Some(mode) = e.mode.as_deref().and_then(mode_of) else {
            return refused(format!("tree.mode of {} must be one of 100644, 100755, 040000, 160000, or 120000", e.path));
        };
        let id = match (e.sha, e.content) {
            (Some(_), Some(_)) => return refused(format!("{} has both sha and content: give one", e.path)),
            (None, Some(text)) => {
                if matches!(mode, EntryKind::Tree | EntryKind::Commit) {
                    return refused(format!("content of {} needs a file's mode", e.path));
                }
                fresh.add(here, Kind::Blob, text.into_bytes())?
            }
            (Some(sha), _) => {
                let id = id_of(&sha, "tree.sha")?;
                let want = match mode {
                    EntryKind::Tree => Some(Kind::Tree),
                    // A submodule's commit is another repository's.
                    EntryKind::Commit => None,
                    _ => Some(Kind::Blob),
                };
                if let Some(want) = want {
                    let kind = match kinds.get(&id) {
                        Some(k) => *k,
                        None => *kinds.entry(id).or_insert(here.kind_of(id)?),
                    };
                    if kind != Some(want) {
                        return refused(format!("tree.sha {sha} is not a valid {want}"));
                    }
                    names.push(id);
                }
                id
            }
            (None, None) => continue,
        };
        editor.upsert(at, mode, id)?;
    }
    let made = editor.write(|t| -> Res<ObjectId> { fresh.add(here, Kind::Tree, bytes_of(t)?) });
    Ok((made.map_err(|e| Fail::Broken(e.to_string().into()))?, names))
}

/// The first commit of `ids` that no tip reaches (anything else is judged by its kind), walking no
/// further than compare does: one too far back to find reads as not reached, since saying that the search
/// was cut short would say that the commit is stored. A tip that isn't a commit here (a tag of a blob,
/// a pull request's head that lives in its fork) is passed over.
fn unreached(g: &gix::Repository, ids: &[ObjectId], tips: &[ObjectId]) -> Option<ObjectId> {
    let commit = |id: ObjectId| kind_of(g, id).ok().flatten() == Some(Kind::Commit);
    let tips: Vec<ObjectId> = if ids.is_empty() { Vec::new() } else { tips.iter().copied().filter(|t| commit(*t)).collect() };
    ids.iter().copied().find(|&id| commit(id) && !super::code::reached(g, id, &tips).unwrap_or(false))
}

/// `{key, object, tips?, strangers?, api}`: see the module's head.
pub(crate) fn make(cfg: &Cfg, repo: &str, g: &gix::Repository, fence: Option<&gix::Repository>, lent: Option<(&gix::Repository, &Judge)>, o: &Value) -> Res<Out> {
    match made(cfg, repo, Here { g, fence, lent }, o) {
        Ok(v) => Ok(Out::Json(200, v)),
        Err(Fail::Refused(why)) => Ok(Out::Json(422, json!({"error": why}))),
        Err(Fail::Broken(e)) => Err(e),
    }
}

/// What a request makes: its object, the ids it names directly, and what isn't stored yet.
struct Composed {
    id: ObjectId,
    kind: Kind,
    names: Vec<ObjectId>,
    fresh: Vec<Obj>,
}

fn compose(here: Here<'_>, o: &Value) -> Made<Composed> {
    let g = here.g;
    let ask: Ask = match serde_json::from_value(o.get("object").cloned().unwrap_or(Value::Null)) {
        Ok(a) => a,
        Err(e) => return refused(e.to_string()),
    };
    let strangers = api::oids(o, "strangers")?;
    let unknown = unreached(g, &strangers, &api::oids(o, "tips")?);
    let mut fresh = Fresh::default();
    let (id, kind, names) = match ask {
        Ask::Blob { content, encoding } => {
            let data = match encoding {
                Encoding::Utf8 => content.into_bytes(),
                Encoding::Base64 => {
                    // GitHub takes base64 wrapped in lines.
                    let packed: String = content.split_ascii_whitespace().collect();
                    match base64::engine::general_purpose::STANDARD.decode(packed) {
                        Ok(d) => d,
                        Err(_) => return refused("content is not valid Base64"),
                    }
                }
            };
            (fresh.add(here, Kind::Blob, data)?, Kind::Blob, Vec::new())
        }
        Ask::Tree { base, entries } => {
            let (id, names) = tree(here, base, entries, unknown, &mut fresh)?;
            (id, Kind::Tree, names)
        }
        Ask::Commit { tree, parents, author, committer, message, signature } => {
            let tree = id_of(&tree, "tree")?;
            if here.kind_of(tree)? != Some(Kind::Tree) {
                return refused("Tree SHA does not exist");
            }
            let parents = parents.iter().map(|p| id_of(p, "parents")).collect::<Made<Vec<_>>>()?;
            for p in &parents {
                if unknown == Some(*p) || here.kind_of(*p)? != Some(Kind::Commit) {
                    return refused("Parent SHA does not exist or is not a commit object");
                }
            }
            let mut names = vec![tree];
            names.extend(&parents);
            let commit = gix::objs::Commit {
                tree,
                parents: parents.into_iter().collect(),
                author: author.signature().map_err(Fail::Refused)?,
                committer: committer.signature().map_err(Fail::Refused)?,
                encoding: None,
                message: message.into(),
                extra_headers: signature.map(|s| (BString::from("gpgsig"), BString::from(s.trim_end()))).into_iter().collect(),
            };
            (fresh.add(here, Kind::Commit, bytes_of(&commit)?)?, Kind::Commit, names)
        }
        Ask::Tag { tag, object, target, tagger, message } => {
            let id = id_of(&object, "object")?;
            let Ok(want) = Kind::from_bytes(target.as_bytes()) else {
                return refused("type must be commit, tree, blob or tag");
            };
            if unknown == Some(id) || here.kind_of(id)? != Some(want) {
                return refused(format!("object is not a valid {want}"));
            }
            if gix::validate::tag::name(tag.as_str().into()).is_err() {
                return refused("tag is not a valid tag name");
            }
            let made = gix::objs::Tag {
                target: id,
                target_kind: want,
                name: tag.into(),
                tagger: Some(tagger.signature().map_err(Fail::Refused)?),
                message: message.into(),
                signature: None,
            };
            (fresh.add(here, Kind::Tag, bytes_of(&made)?)?, Kind::Tag, vec![id])
        }
    };
    Ok(Composed { id, kind, names, fresh: fresh.objects })
}

fn made(cfg: &Cfg, repo: &str, here: Here<'_>, o: &Value) -> Made<Value> {
    let Composed { id, kind, names, fresh } = compose(here, o)?;
    let g = here.g;
    let stored = if fresh.is_empty() { Value::Null } else { api::store_objects(cfg, repo, o, &fresh)? };
    // `g` sees only the packs its request listed (`View`), never the one just stored: the answer
    // reads what was made from memory, over them.
    let shown = g.clone().with_object_memory();
    for obj in &fresh {
        gix::objs::Write::write_buf(&shown.objects, obj.kind, &obj.data)?;
    }
    let g = &shown;
    let value = match kind {
        Kind::Commit => api::commit_json(&g.find_commit(id)?)?,
        Kind::Tag => super::tags::tag(g, id)?.unwrap_or(Value::Null),
        Kind::Tree => serde_json::from_slice(&super::code::shallow_tree(g, id, o.get("api").and_then(Value::as_str).unwrap_or(""))?)?,
        Kind::Blob => Value::Null,
    };
    Ok(json!({
        "oid": id.to_string(),
        "kind": kind.to_string(),
        "pack": stored,
        "names": names.iter().map(ToString::to_string).collect::<Vec<_>>(),
        "value": value,
    }))
}

/// `{oid, tips, old?}` → `{kind, known, forward}`. `kind` null: no such object. `known`: a commit a
/// tip reaches, or (for a tag, tree or blob) false. `forward`: `old` is an ancestor of `oid`, or is
/// `oid`; null when `old` isn't given, it isn't a commit, or `oid` isn't known.
pub(crate) fn reach(g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let tips = api::oids(o, "tips")?;
    let kind = kind_of(g, id)?;
    let known = kind == Some(Kind::Commit) && unreached(g, &[id], &tips).is_none();
    let old = o.get("old").and_then(Value::as_str).map(|s| ObjectId::from_hex(s.as_bytes())).transpose()?;
    let forward = match old {
        Some(old) if known && kind_of(g, old)? == Some(Kind::Commit) => match super::code::reached(g, old, &[id]) {
            Ok(f) => Some(f),
            Err(v) => return Ok(Out::Json(422, v)),
        },
        _ => None,
    };
    Ok(Out::Json(200, json!({"kind": kind.map(|k| k.to_string()), "known": known, "forward": forward})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    fn run(dir: &Path, args: &[&str], stdin: &[u8]) -> String {
        let mut c = Command::new("git");
        c.arg("-C").arg(dir).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        for (k, v) in [("GIT_AUTHOR", "Mona"), ("GIT_COMMITTER", "Hubot")] {
            c.env(format!("{k}_NAME"), v).env(format!("{k}_EMAIL"), "m@example.com").env(format!("{k}_DATE"), "1700000000 +0200");
        }
        let mut p = c.spawn().unwrap();
        p.stdin.take().unwrap().write_all(stdin).unwrap();
        let o = p.wait_with_output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8(o.stdout).unwrap().trim_end().to_owned()
    }

    /// A repository with two commits on main, and one on a side branch no ref keeps.
    fn repo(name: &str) -> (Repo, gix::Repository) {
        let r = Repo(std::env::temp_dir().join(format!("make-{}-{name}", std::process::id())));
        std::fs::create_dir_all(r.0.join("src/deep")).unwrap();
        run(&r.0, &["init", "-q", "-b", "main"], b"");
        std::fs::write(r.0.join("README.md"), "one\n").unwrap();
        std::fs::write(r.0.join("src/deep/a.txt"), "a\n").unwrap();
        std::fs::write(r.0.join("src/b.txt"), "b\n").unwrap();
        run(&r.0, &["add", "."], b"");
        run(&r.0, &["commit", "-qm", "one"], b"");
        run(&r.0, &["commit", "-q", "--allow-empty", "-m", "two"], b"");
        let g = gix::open_opts(&r.0, gix::open::Options::isolated()).unwrap();
        (r, g)
    }

    /// Every object `g` holds may be named.
    fn all(g: &gix::Repository) -> Here<'_> {
        Here { g, fence: None, lent: None }
    }

    /// Compose it, and give git the pack: the id, after git has checked every object strictly.
    fn kept(r: &Repo, g: &gix::Repository, o: Value) -> String {
        let c = match compose(all(g), &o) {
            Ok(c) => c,
            Err(Fail::Refused(why)) => panic!("refused: {why}"),
            Err(Fail::Broken(e)) => panic!("broken: {e}"),
        };
        if !c.fresh.is_empty() {
            run(&r.0, &["index-pack", "--stdin", "--strict"], &githost_commit::pack(&c.fresh).unwrap().0);
        }
        c.id.to_string()
    }

    fn refusal(g: &gix::Repository, o: Value) -> String {
        match compose(all(g), &o) {
            Err(Fail::Refused(why)) => why,
            Err(Fail::Broken(e)) => panic!("broken: {e}"),
            Ok(c) => panic!("made {}", c.id),
        }
    }

    const WHO: &str = "Mona";
    fn who() -> Value {
        json!({"name": WHO, "email": "m@example.com", "time": 1_700_000_000, "offset": 7200})
    }

    #[test]
    fn a_blob_is_git_s_own() {
        let (r, g) = repo("blob");
        let text = kept(&r, &g, json!({"object": {"kind": "blob", "content": "h\u{e9}llo\n", "encoding": "utf-8"}}));
        assert_eq!(text, run(&r.0, &["hash-object", "--stdin"], "h\u{e9}llo\n".as_bytes()));
        // Wrapped in lines, as clients send it; bytes that aren't text.
        let bytes = kept(&r, &g, json!({"object": {"kind": "blob", "content": "AP8A\n/wo=\n", "encoding": "base64"}}));
        assert_eq!(bytes, run(&r.0, &["hash-object", "--stdin"], &[0, 255, 0, 255, 10]));
        assert_eq!(refusal(&g, json!({"object": {"kind": "blob", "content": "a*", "encoding": "base64"}})), "content is not valid Base64");
        // One already stored makes nothing.
        let Ok(again) = compose(all(&g), &json!({"object": {"kind": "blob", "content": "one\n", "encoding": "utf-8"}})) else { panic!() };
        assert!(again.fresh.is_empty());
    }

    #[test]
    fn a_tree_laid_over_its_base_is_git_s_own() {
        let (r, g) = repo("tree");
        let base = run(&r.0, &["rev-parse", "HEAD^{tree}"], b"");
        let blob = run(&r.0, &["rev-parse", "HEAD:README.md"], b"");
        let made = kept(&r, &g, json!({"object": {"kind": "tree", "base": base, "entries": [
            {"path": "new/dir/x.sh", "mode": "100755", "sha": blob},
            {"path": "src/deep/a.txt", "mode": "100644", "content": "changed\n"},
            {"path": "src/b.txt"},
            {"path": "README.md", "mode": "120000", "sha": blob},
        ]}}));
        // The same edits with git's own index.
        std::fs::create_dir_all(r.0.join("new/dir")).unwrap();
        std::fs::write(r.0.join("src/deep/a.txt"), "changed\n").unwrap();
        run(&r.0, &["add", "src/deep/a.txt"], b"");
        run(&r.0, &["rm", "-q", "--cached", "src/b.txt"], b"");
        run(&r.0, &["update-index", "--add", "--cacheinfo", &format!("100755,{blob},new/dir/x.sh")], b"");
        run(&r.0, &["update-index", "--add", "--cacheinfo", &format!("120000,{blob},README.md")], b"");
        assert_eq!(made, run(&r.0, &["write-tree"], b""));
        // Taking out a directory's last file takes out the directory, as git's index does.
        let gone = kept(&r, &g, json!({"object": {"kind": "tree", "base": base, "entries": [{"path": "src/deep/a.txt"}]}}));
        assert_eq!(run(&r.0, &["ls-tree", "-r", "--name-only", &gone], b""), "README.md\nsrc/b.txt");
        assert!(!run(&r.0, &["ls-tree", "-r", "-t", &gone], b"").contains("deep"));
        // No base: only what's named.
        let alone = kept(&r, &g, json!({"object": {"kind": "tree", "base": null, "entries": [{"path": "only", "mode": "100644", "sha": blob}]}}));
        assert_eq!(run(&r.0, &["ls-tree", "--name-only", &alone], b""), "only");
    }

    #[test]
    fn a_tree_names_only_what_is_here_at_paths_git_takes() {
        let (r, g) = repo("tree-refused");
        let blob = run(&r.0, &["rev-parse", "HEAD:README.md"], b"");
        let one = |path: &str, mode: &str, sha: &str| refusal(&g, json!({"object": {"kind": "tree", "base": null, "entries": [{"path": path, "mode": mode, "sha": sha}]}}));
        let none = "1".repeat(40);
        assert_eq!(one("a", "100644", &none), format!("tree.sha {none} is not a valid blob"));
        assert_eq!(one("a", "040000", &blob), format!("tree.sha {blob} is not a valid tree"));
        assert!(one("a", "100600", &blob).starts_with("tree.mode"));
        for path in ["", "/a", "a//b", "a/../b", ".git/config", "a/.GIT/x", "."] {
            assert!(one(path, "100644", &blob).contains("malformed path component"), "{path}");
        }
    }

    #[test]
    fn a_commit_and_a_tag_are_git_s_own() {
        let (r, g) = repo("commit");
        let (head, tree) = (run(&r.0, &["rev-parse", "HEAD"], b""), run(&r.0, &["rev-parse", "HEAD^{tree}"], b""));
        let hubot = json!({"name": "Hubot", "email": "m@example.com", "time": 1_700_000_000, "offset": 7200});
        let made = kept(&r, &g, json!({"object": {"kind": "commit", "tree": tree, "parents": [head], "author": who(), "committer": hubot, "message": "three\n"}}));
        assert_eq!(made, run(&r.0, &["commit-tree", &tree, "-p", &head], b"three\n"));
        let tag = kept(&r, &g, json!({"object": {"kind": "tag", "tag": "v1", "object": made, "target": "commit", "tagger": who(), "message": "One\n"}}));
        let git = run(&r.0, &["mktag"], format!("object {made}\ntype commit\ntag v1\ntagger {WHO} <m@example.com> 1700000000 +0200\n\nOne\n").as_bytes());
        assert_eq!(tag, git);
        let bad = |k: &str, v: Value| {
            let mut c = json!({"kind": "commit", "tree": tree, "parents": [head], "author": who(), "committer": who(), "message": "m"});
            c[k] = v;
            refusal(&g, json!({"object": c}))
        };
        assert_eq!(bad("tree", json!(head)), "Tree SHA does not exist");
        assert_eq!(bad("parents", json!([tree])), "Parent SHA does not exist or is not a commit object");
        assert!(bad("author", json!({"name": "a\nb", "email": "x", "time": 0})).starts_with("a name and an email"));
    }

    /// A commit stored here that no tip reaches reads as one that isn't stored, as a parent too.
    #[test]
    fn a_commit_no_tip_reaches_is_not_there() {
        let (r, g) = repo("reach");
        let (head, tree) = (run(&r.0, &["rev-parse", "HEAD"], b""), run(&r.0, &["rev-parse", "HEAD^{tree}"], b""));
        let first = run(&r.0, &["rev-parse", "HEAD~1"], b"");
        let side = run(&r.0, &["commit-tree", &tree, "-p", &first], b"side\n");
        let asked = |o: Value| match reach(&g, &o).unwrap() {
            Out::Json(200, v) => v,
            _ => panic!("not answered"),
        };
        let known = |id: &str, tips: &[&str]| asked(json!({"oid": id, "tips": tips}))["known"].clone();
        assert_eq!(known(&first, &[&head]), true);
        assert_eq!(known(&head, &[&head]), true);
        assert_eq!(known(&side, &[&head]), false);
        assert_eq!(known(&side, &[&head, &side]), true);
        assert_eq!(known(&head, &[]), false);
        assert_eq!(known(&tree, &[&head]), false);
        // Tips that aren't commits here don't get in the way.
        assert_eq!(known(&first, &[&tree, &"1".repeat(40), &head]), true);
        assert_eq!(asked(json!({"oid": "1".repeat(40), "tips": [head]}))["kind"], Value::Null);
        // Forward only when the old tip is an ancestor.
        assert_eq!(asked(json!({"oid": head, "tips": [head], "old": first}))["forward"], true);
        assert_eq!(asked(json!({"oid": side, "tips": [side], "old": head}))["forward"], false);
        let child = |parent: &str| json!({"strangers": [parent], "tips": [head], "object": {"kind": "commit", "tree": tree, "parents": [parent], "author": who(), "committer": who(), "message": "m"}});
        assert!(compose(all(&g), &child(&first)).is_ok());
        assert_eq!(refusal(&g, child(&side)), refusal(&g, child(&"1".repeat(40))));
        // Nor is its tree had by naming it as the base.
        let over = |base: &str| json!({"strangers": [base], "tips": [head], "object": {"kind": "tree", "base": base, "entries": []}});
        assert!(compose(all(&g), &over(&first)).is_ok());
        assert!(compose(all(&g), &over(&tree)).is_ok());
        assert_eq!(refusal(&g, over(&side)), refusal(&g, over(&"1".repeat(40))));
    }

    #[test]
    fn what_only_a_fenced_pack_holds_is_not_here() {
        let (r, fenced) = repo("fence");
        // `g` holds all of `r` and a commit only a pack outside the fence holds: its blob, tree and commit.
        let more = Repo(std::env::temp_dir().join(format!("make-{}-fence-more", std::process::id())));
        run(&std::env::temp_dir(), &["clone", "-q", "--no-local", &r.0.to_string_lossy(), &more.0.to_string_lossy()], b"");
        let blob = run(&more.0, &["hash-object", "-w", "--stdin"], b"set apart\n");
        let inner = run(&more.0, &["mktree"], format!("100644 blob {blob}\tx\n").as_bytes());
        let commit = run(&more.0, &["commit-tree", &inner, "-m", "apart"], b"");
        let g = gix::open_opts(&more.0, gix::open::Options::isolated()).unwrap();
        let here = Here { g: &g, fence: Some(&fenced), lent: None };
        let head = run(&r.0, &["rev-parse", "HEAD"], b"");
        let tree = run(&r.0, &["rev-parse", "HEAD^{tree}"], b"");
        let readme = run(&r.0, &["rev-parse", "HEAD:README.md"], b"");
        let none = "1".repeat(40);
        let answer = |o: &Value| match compose(here, o) {
            Err(Fail::Refused(why)) => Err(why),
            Err(Fail::Broken(e)) => panic!("broken: {e}"),
            Ok(c) => Ok(c.fresh.len()),
        };
        // Each id is answered as one that isn't stored, in the same words.
        let absent = |ask: &dyn Fn(&str) -> Value, id: &str| {
            let said = answer(&ask(id));
            assert!(said.is_err(), "{id} was taken");
            assert_eq!(said.map_err(|e| e.replace(id, &none)), answer(&ask(&none)));
        };
        let entry = |mode: &str, sha: &str| json!({"object": {"kind": "tree", "base": null, "entries": [{"path": "p", "mode": mode, "sha": sha}]}});
        assert!(answer(&entry("100644", &readme)).is_ok());
        absent(&|id| entry("100644", id), &blob);
        absent(&|id| entry("040000", id), &inner);
        let base = |b: &str| json!({"object": {"kind": "tree", "base": b, "entries": []}});
        assert!(answer(&base(&tree)).is_ok());
        absent(&base, &inner);
        absent(&base, &commit);
        let child = |tree: &str, parent: &str| json!({"object": {"kind": "commit", "tree": tree, "parents": [parent], "author": who(), "committer": who(), "message": "m"}});
        assert!(answer(&child(&tree, &head)).is_ok());
        absent(&|id| child(id, &head), &inner);
        absent(&|id| child(&tree, id), &commit);
        let tag = |object: &str, target: &str| json!({"object": {"kind": "tag", "tag": "v1", "object": object, "target": target, "tagger": who(), "message": "m"}});
        assert!(answer(&tag(&head, "commit")).is_ok());
        absent(&|id| tag(id, "blob"), &blob);
        absent(&|id| tag(id, "commit"), &commit);
        // Sent whole, it's stored again: what's made never rests on a pack set apart.
        let inline = json!({"object": {"kind": "tree", "base": null, "entries": [{"path": "x", "mode": "100644", "content": "set apart\n"}]}});
        assert_eq!(answer(&inline), Ok(2));
        assert_eq!(compose(all(&g), &inline).map(|c| c.fresh.len()).ok(), Some(0));
    }

    #[test]
    fn what_only_a_lent_pack_holds_is_here_only_where_the_fork_reached_it() {
        let (r, fenced) = repo("lent");
        // `g`: all of `r`, and two blobs only borrowed packs hold; the fork's last scan reached one.
        let more = Repo(std::env::temp_dir().join(format!("make-{}-lent-more", std::process::id())));
        run(&std::env::temp_dir(), &["clone", "-q", "--no-local", &r.0.to_string_lossy(), &more.0.to_string_lossy()], b"");
        let own = run(&more.0, &["hash-object", "-w", "--stdin"], b"the fork's own\n");
        let parents = run(&more.0, &["hash-object", "-w", "--stdin"], b"the parent's alone\n");
        let g = gix::open_opts(&more.0, gix::open::Options::isolated()).unwrap();
        let id = |h: &str| ObjectId::from_hex(h.as_bytes()).unwrap();
        let judge = Judge::of_reach(&[id(&own)], &more.0.join("reach"));
        let here = Here { g: &g, fence: Some(&fenced), lent: Some((&g, &judge)) };
        let entry = |sha: &str| json!({"object": {"kind": "tree", "base": null, "entries": [{"path": "p", "mode": "100644", "sha": sha}]}});
        let answer = |o: &Value| match compose(here, o) {
            Err(Fail::Refused(why)) => Err(why),
            Err(Fail::Broken(e)) => panic!("broken: {e}"),
            Ok(c) => Ok(c.fresh.len()),
        };
        assert!(answer(&entry(&own)).is_ok());
        let none = "1".repeat(40);
        assert_eq!(answer(&entry(&parents)).map_err(|e| e.replace(&parents, &none)), answer(&entry(&none)));
        assert!(answer(&entry(&parents)).is_err());
        // Without the fork's reach, the lent packs are fenced whole.
        let fenced_whole = Here { g: &g, fence: Some(&fenced), lent: None };
        assert!(matches!(compose(fenced_whole, &entry(&own)), Err(Fail::Refused(_))));
    }
}
