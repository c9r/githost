//! githost's own tokens in what a write would store (program projects/platform/issues/secret-scanning.md).
//!
//! A token's text is `gh<kind>_` + 43 base64url characters + `.` + version + `.` + account id (auth's
//! mintToken), so a match names the one account that can tell whether it's live and revoke it. The same
//! shape as lib's `leaked.ts` LEAK, which scans transcripts: not inside a longer word, kinds as auth mints
//! them (`o` is a web session's), the version at most 6 digits and the account id at most 16, neither
//! followed by another digit.
//!
//! The engine holds no keys and revokes nothing: it answers each token's account and hash (SHA-256 hex of
//! its text, as auth keeps it), never the text, and the Repo has them revoked before any ref moves. Nothing
//! here prints or returns a token's text.

use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// The most distinct tokens one write answers. Past it the write is refused whole: a pack of 10,000 fake
/// tokens is one refusal, not 10,000 revocations.
pub const MAX_TOKENS: usize = 32;
/// The most accounts one write's tokens may belong to: the Repo makes one revoke call per account, and
/// that's what its receive's bound allows. Past it the write is refused whole too.
pub const MAX_ACCOUNTS: usize = 4;

const PREFIX: usize = 4; // `gh<kind>_`
const SECRET: usize = 43;

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Where a run of `max` digits at most, not starting with 0, ends; None if there's none at `i`.
fn digits(s: &[u8], i: usize, max: usize) -> Option<usize> {
    if !(b'1'..=b'9').contains(s.get(i)?) {
        return None;
    }
    let mut j = i + 1;
    while j < s.len() && j - i < max && s[j].is_ascii_digit() {
        j += 1;
    }
    Some(j)
}

/// The token starting at `at` (where `gh` is), if one does: its account id and its text.
fn token_at(hay: &[u8], at: usize) -> Option<(u64, &[u8])> {
    if at > 0 && word(hay[at - 1]) {
        return None;
    }
    let s = &hay[at..];
    if s.len() < PREFIX + SECRET + 4 || !b"pourcan".contains(&s[2]) || s[3] != b'_' {
        return None;
    }
    if !s[PREFIX..PREFIX + SECRET].iter().all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return None;
    }
    let mut i = PREFIX + SECRET;
    if s.get(i) != Some(&b'.') {
        return None;
    }
    i = digits(s, i + 1, 6)?;
    if s.get(i) != Some(&b'.') {
        return None;
    }
    let from = i + 1;
    let end = digits(s, from, 16)?;
    if s.get(end).is_some_and(u8::is_ascii_digit) {
        return None;
    }
    let account = std::str::from_utf8(&s[from..end]).ok()?.parse().ok()?;
    Some((account, &s[..end]))
}

/// Each token in `hay`, as its account id and its text, in order.
pub fn tokens(hay: &[u8]) -> impl Iterator<Item = (u64, &[u8])> {
    memchr::memmem::find_iter(hay, b"gh").filter_map(move |at| token_at(hay, at))
}

/// A token's hash as auth keeps it: SHA-256 of its text, lowercase hex.
pub fn hash(token: &[u8]) -> String {
    Sha256::digest(token).iter().map(|b| format!("{b:02x}")).collect()
}

/// The tokens a write holds, by hash: whose each is and the first object it was seen in. At most
/// MAX_TOKENS, then `more`. Filled from many threads under a lock; which ones are kept past the bound
/// depends on their order, but past it the write is refused and none is named.
#[derive(Debug, Default)]
pub struct Seen {
    pub by_hash: BTreeMap<String, (u64, gix::ObjectId)>,
    pub more: bool,
}

impl Seen {
    /// Look through one object's bytes.
    pub fn look(&mut self, data: &[u8], object: gix::ObjectId) {
        for (account, token) in tokens(data) {
            let h = hash(token);
            if self.by_hash.contains_key(&h) {
                continue;
            }
            if self.by_hash.len() == MAX_TOKENS {
                self.more = true;
                return;
            }
            self.by_hash.insert(h, (account, object));
        }
    }

    /// The distinct accounts the tokens belong to.
    pub fn accounts(&self) -> usize {
        self.by_hash.values().map(|(a, _)| *a).collect::<std::collections::BTreeSet<_>>().len()
    }

    /// More than one write can revoke: refused whole.
    pub fn over_bound(&self) -> bool {
        self.more || self.accounts() > MAX_ACCOUNTS
    }
}

/// A token found in a write: its account, its hash, and where (the push's commit that brings it, and the
/// file's path when it's in a blob). Never its text.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Found {
    pub account: u64,
    pub hash: String,
    pub object: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// A write refused because it holds more githost tokens than one write can revoke: the Repo words it.
#[derive(Debug)]
pub struct TooMany {
    /// How many distinct tokens were seen (at least MAX_TOKENS + 1 when `more`).
    pub found: usize,
    pub accounts: usize,
}

impl std::fmt::Display for TooMany {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "this push holds more githost credentials than one push can revoke ({} found, of {} accounts); remove them and push again",
            self.found, self.accounts
        )
    }
}

impl std::error::Error for TooMany {}

impl Seen {
    /// The refusal for a write over the bound.
    pub fn too_many(&self) -> TooMany {
        TooMany { found: self.by_hash.len() + usize::from(self.more), accounts: self.accounts() }
    }

    /// What was seen, traced to the commit and path that bring each (through `db`'s trees from `commits`).
    pub fn found<D: gix::objs::Find>(
        &self,
        db: &D,
        commits: &[gix::ObjectId],
    ) -> Result<Vec<Found>, Box<dyn std::error::Error + Send + Sync>> {
        let mut out = Vec::with_capacity(self.by_hash.len());
        for (h, (account, object)) in &self.by_hash {
            let (commit, path) = if commits.contains(object) {
                (Some(object.to_string()), None)
            } else {
            };
            out.push(Found { account: *account, hash: h.clone(), object: object.to_string(), commit, path });
        }
        Ok(out)
    }
}

/// Most distinct trees one trace reads: past them, what wasn't met yet is answered without a commit or path.
/// A refusal doesn't need a path to be right, and the walk's memory and time stay bounded however large the
/// write (rev-eng: an llvm-sized import holds millions of trees).
const MAX_TRACE_TREES: usize = 100_000;

/// For each of `targets`, the first of `commits` whose tree holds it, and its path there (empty for the root
/// tree): only on a refusal. One walk for all of them, through trees `db` has, each read once, which stops when
/// every target is met or past MAX_TRACE_TREES. A target nothing names, or past the bound, is absent.
fn bringing<D: gix::objs::Find>(
    db: &D,
    commits: &[gix::ObjectId],
    targets: &std::collections::HashSet<gix::ObjectId>,
) -> Result<std::collections::HashMap<gix::ObjectId, (gix::ObjectId, String)>, Box<dyn std::error::Error + Send + Sync>> {
    let mut met = std::collections::HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut buf = Vec::new();
    'commits: for &c in commits {
        if met.len() == targets.len() {
            break;
        }
        let root = {
            let Some(o) = db.try_find(&c, &mut buf)? else { continue };
            let Ok(commit) = gix::objs::CommitRef::from_bytes(o.data, c.kind()) else { continue };
            commit.tree()
        };
        if targets.contains(&root) {
            met.entry(root).or_insert_with(|| (c, String::new()));
        }
        // Depth first, with the path to each tree beside it.
        let mut stack = vec![(root, String::new())];
        while let Some((tree, prefix)) = stack.pop() {
            if met.len() == targets.len() {
                break 'commits;
            }
            if !seen.insert(tree) {
                continue;
            }
            if seen.len() > MAX_TRACE_TREES {
                break 'commits;
            }
            let Some(t) = db.try_find(&tree, &mut buf)? else { continue };
            let Ok(t) = gix::objs::TreeRef::from_bytes(t.data, tree.kind()) else { continue };
            for e in &t.entries {
                let oid = e.oid.to_owned();
                let hit = targets.contains(&oid) && !met.contains_key(&oid);
                if !hit && !e.mode.is_tree() {
                    continue;
                }
                let path = if prefix.is_empty() { e.filename.to_string() } else { format!("{prefix}/{}", e.filename) };
                if hit {
                    met.insert(oid, (c, path.clone()));
                }
                if e.mode.is_tree() {
                    stack.push((oid, path));
                }
            }
        }
    }
    Ok(met)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made up: the shape of a token, no real one.
    fn token(kind: char, account: &str) -> String {
        format!("gh{kind}_{}.1.{account}", "A".repeat(SECRET))
    }

    #[test]
    fn finds_each_kind_and_its_account() {
        for kind in ['p', 'o', 'u', 'r', 'c', 'a', 'n'] {
            let t = token(kind, "1099511629844");
            let hay = format!("KEY={t}\n");
            let got: Vec<_> = tokens(hay.as_bytes()).collect();
            assert_eq!(got, vec![(1_099_511_629_844, t.as_bytes())], "{kind}");
        }
    }

    #[test]
    fn leaves_look_alikes() {
        let t = token('p', "101");
        for hay in [
            format!("x{t}"),                                  // inside a longer word
            format!("_{t}"),
            token('z', "101"),                                // a kind auth never mints
            format!("ghp_{}.1.101", "A".repeat(SECRET - 1)),  // a short secret
            format!("ghp_{}.0.101", "A".repeat(SECRET)),      // a version from 0
            format!("ghp_{}.1.0101", "A".repeat(SECRET)),     // an account from 0
            format!("ghp_{}.1.{}", "A".repeat(SECRET), "1".repeat(17)), // 17 digits
            format!("ghp_{}.1234567.101", "A".repeat(SECRET)), // a 7-digit version
            format!("ghp_{}!.1.101", "A".repeat(SECRET)),
        ] {
            assert_eq!(tokens(hay.as_bytes()).count(), 0, "{hay}");
        }
        // Ended by anything but a digit, or by the end.
        assert_eq!(tokens(format!("{t}.").as_bytes()).count(), 1);
        assert_eq!(tokens(t.as_bytes()).count(), 1);
    }

    #[test]
    fn hashes_as_auth_does() {
        // SHA-256 of "abc", as crypto.subtle gives it in hex.
        assert_eq!(hash(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn bounds_what_one_write_answers() {
        let id = gix::ObjectId::null(gix::hash::Kind::Sha1);
        let mut seen = Seen::default();
        let same = token('p', "7");
        seen.look(format!("{same} {same}").as_bytes(), id);
        assert_eq!(seen.by_hash.len(), 1, "the same token once");
        for a in 1..=MAX_ACCOUNTS as u64 {
            seen.look(token('u', &a.to_string()).as_bytes(), id);
        }
        assert_eq!(seen.accounts(), MAX_ACCOUNTS + 1);
        assert!(seen.over_bound(), "past MAX_ACCOUNTS");
        let mut many = Seen::default();
        let text: String = (0..=MAX_TOKENS).map(|i| format!("ghp_{:A>43}.1.7 ", i)).collect();
        many.look(text.as_bytes(), id);
        assert_eq!(many.by_hash.len(), MAX_TOKENS);
        assert!(many.more && many.over_bound());
        assert!(many.too_many().to_string().contains("33 found"));
    }
}
