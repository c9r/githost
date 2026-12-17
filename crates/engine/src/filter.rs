//! Partial-clone filters (`git clone --filter=…`), as git's own server applies them
//! (list-objects-filter.c): which objects a fetch leaves out. Commits and tags pass every filter
//! but `object:type`, which keeps only its own type, commits and tags included.

use std::collections::HashMap;

use gix::ObjectId;
use gix::objs::Kind;

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// One filter. `combine:` is a list of them, and an object passes when every one keeps it.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Part {
    /// `blob:none`
    BlobNone,
    /// `blob:limit=<n>`: blobs smaller than n bytes.
    BlobLimit(u64),
    /// `tree:<depth>`: trees and blobs fewer than `depth` levels below a commit's root tree (the
    /// root is at 0), at the shallowest place each appears.
    Tree(u32),
    /// `object:type=<type>`: trees and blobs only of this kind.
    Type(Kind),
}

/// A fetch's filter: empty when there is none.
#[derive(Clone, PartialEq, Debug, Default)]
pub(crate) struct Filter(pub(crate) Vec<Part>);

/// A filter githost refuses, with the message git's own server sends in its `ERR` line.
#[derive(Debug, PartialEq)]
pub(crate) struct Refused(pub(crate) String);

impl Filter {
    pub(crate) fn is_none(&self) -> bool {
        self.0.is_empty()
    }

    /// The smallest `tree:<depth>`, when there is one.
    pub(crate) fn depth(&self) -> Option<u32> {
        self.0.iter().filter_map(|p| if let Part::Tree(d) = p { Some(*d) } else { None }).min()
    }

    /// Whether any tree or blob can pass, so the walk must open trees at all.
    pub(crate) fn opens_trees(&self) -> bool {
        !self.0.iter().any(|p| matches!(p, Part::Tree(0) | Part::Type(Kind::Commit | Kind::Tag)))
    }

    /// Whether an object of `kind` at `depth` passes (`size` is read only for `blob:limit`).
    pub(crate) fn keeps(&self, kind: Kind, depth: u32, size: impl Fn() -> Res<u64>) -> Res<bool> {
        if matches!(kind, Kind::Commit | Kind::Tag) {
            // object:type is the one filter that leaves out commits and tags (the client fetches
            // the refs' own on demand, as a promisor remote's).
            return Ok(self.0.iter().all(|p| !matches!(p, Part::Type(t) if *t != kind)));
        }
        for p in &self.0 {
            let ok = match (*p, kind) {
                (Part::BlobNone, Kind::Blob) => false,
                (Part::BlobLimit(n), Kind::Blob) => size()? < n,
                (Part::Tree(d), _) => depth < d,
                (Part::Type(t), k) => t == k,
                _ => true,
            };
            if !ok {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// `%XX` escapes in a `combine:` part (git url-encodes each part's reserved characters).
fn unescape(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A size with git's optional k, m or g suffix (git_parse_ulong).
fn size(n: &str) -> Option<u64> {
    let (num, mul) = match n.as_bytes().last()?.to_ascii_lowercase() {
        b'k' => (&n[..n.len() - 1], 1u64 << 10),
        b'm' => (&n[..n.len() - 1], 1 << 20),
        b'g' => (&n[..n.len() - 1], 1 << 30),
        _ => (n, 1),
    };
    num.parse::<u64>().ok()?.checked_mul(mul)
}

fn parse_into(spec: &str, out: &mut Vec<Part>) -> Result<(), Refused> {
    let invalid = || Refused(format!("invalid filter-spec '{spec}'"));
    if spec == "blob:none" {
        out.push(Part::BlobNone);
    } else if let Some(n) = spec.strip_prefix("blob:limit=") {
        out.push(Part::BlobLimit(size(n).ok_or_else(invalid)?));
    } else if let Some(d) = spec.strip_prefix("tree:") {
        out.push(Part::Tree(d.parse().map_err(|_| invalid())?));
    } else if let Some(t) = spec.strip_prefix("object:type=") {
        out.push(Part::Type(Kind::from_bytes(t.as_bytes()).map_err(|_| invalid())?));
    } else if spec.starts_with("sparse:oid=") {
        // Served by no forge we know of, and costly to match git on exactly: refused as git's
        // own server refuses a filter it has disabled (uploadpackfilter.sparse:oid.allow=false).
        return Err(Refused("filter 'sparse:oid' not supported".into()));
    } else if let Some(list) = spec.strip_prefix("combine:") {
        if list.is_empty() {
            return Err(invalid());
        }
        for sub in list.split('+') {
            let sub = unescape(sub).ok_or_else(invalid)?;
            if sub.is_empty() {
                return Err(invalid());
            }
            parse_into(&sub, out)?;
        }
    } else {
        return Err(invalid());
    }
    Ok(())
}

/// The filter a `filter <spec>` line asks for.
pub(crate) fn parse(spec: Option<&str>) -> Result<Filter, Refused> {
    let mut parts = Vec::new();
    if let Some(s) = spec {
        parse_into(s, &mut parts)?;
    }
    Ok(Filter(parts))
}

/// Trees and blobs fewer than `limit` levels below `roots` (each at depth 0), with the shallowest
/// depth each was found at. Like git's tree:<depth> walk, a tree seen before is opened again only
/// when it turns up shallower. Gitlinks are left out.
pub(crate) fn within_depth(db: &impl crate::Odb, roots: &[ObjectId], limit: u32) -> Res<HashMap<ObjectId, (Kind, u32)>> {
    let mut found: HashMap<ObjectId, (Kind, u32)> = HashMap::new();
    if limit == 0 {
        return Ok(found);
    }
    let mut stack: Vec<(ObjectId, u32)> = roots.iter().map(|r| (*r, 0)).collect();
    let mut buf = Vec::new();
    while let Some((id, depth)) = stack.pop() {
        if found.get(&id).is_some_and(|&(_, d)| d <= depth) {
            continue;
        }
        found.insert(id, (Kind::Tree, depth));
        if depth + 1 >= limit {
            continue;
        }
        let tree = gix::objs::Find::try_find(db, &id, &mut buf)?.ok_or("missing tree")?.decode()?.into_tree().ok_or("not a tree")?;
        for e in &tree.entries {
            let child = e.oid.to_owned();
            if e.mode.is_tree() {
                stack.push((child, depth + 1));
            } else if e.mode.is_blob() || e.mode.is_link() {
                let d = found.entry(child).or_insert((Kind::Blob, depth + 1));
                d.1 = d.1.min(depth + 1);
            }
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_git_sends() {
        assert_eq!(parse(None).unwrap(), Filter(vec![]));
        assert_eq!(parse(Some("blob:limit=1k")).unwrap(), Filter(vec![Part::BlobLimit(1024)]));
        assert_eq!(parse(Some("blob:limit=2M")).unwrap(), Filter(vec![Part::BlobLimit(2 << 20)]));
        assert_eq!(parse(Some("tree:3")).unwrap(), Filter(vec![Part::Tree(3)]));
        assert_eq!(parse(Some("object:type=blob")).unwrap(), Filter(vec![Part::Type(Kind::Blob)]));
        assert_eq!(
            parse(Some("combine:tree:2+blob:limit=1k+object%3atype=tree")).unwrap(),
            Filter(vec![Part::Tree(2), Part::BlobLimit(1024), Part::Type(Kind::Tree)])
        );
        assert_eq!(parse(Some("sparse:oid=main:.sparse")).unwrap_err().0, "filter 'sparse:oid' not supported");
        assert_eq!(parse(Some("combine:blob:none+sparse:oid=abc")).unwrap_err().0, "filter 'sparse:oid' not supported");
        for bad in ["tree:x", "object:type=car", "combine:", "combine:blob:none+", "blob:limit=", "sparse:path=x", "nope"] {
            assert_eq!(parse(Some(bad)).unwrap_err().0, format!("invalid filter-spec '{bad}'"), "{bad}");
        }
    }

    #[test]
    fn keeps_as_git_does() {
        let k = |f: &str, kind, depth, size: u64| parse(Some(f)).unwrap().keeps(kind, depth, || Ok(size)).unwrap();
        assert!(!k("object:type=blob", Kind::Commit, 0, 0) && !k("object:type=blob", Kind::Tag, 0, 0));
        assert!(k("object:type=commit", Kind::Commit, 0, 0) && !k("object:type=commit", Kind::Tag, 0, 0));
        assert!(k("tree:0", Kind::Commit, 0, 0) && k("blob:none", Kind::Tag, 0, 0));
        assert!(!k("object:type=blob", Kind::Tree, 0, 0) && k("object:type=blob", Kind::Blob, 3, 0));
        assert!(k("tree:1", Kind::Tree, 0, 0) && !k("tree:1", Kind::Blob, 1, 0) && k("tree:2", Kind::Blob, 1, 0));
        assert!(k("blob:limit=10", Kind::Blob, 0, 9) && !k("blob:limit=10", Kind::Blob, 0, 10));
        assert!(!k("combine:tree:2+blob:none", Kind::Blob, 1, 0) && k("combine:tree:2+blob:none", Kind::Tree, 1, 0));
        assert!(!parse(Some("tree:0")).unwrap().opens_trees() && !parse(Some("object:type=tag")).unwrap().opens_trees());
        assert!(parse(Some("object:type=tree")).unwrap().opens_trees());
    }
}
