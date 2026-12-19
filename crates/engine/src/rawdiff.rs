//! A pull request as text, the way GitHub answers `Accept: application/vnd.github.v3.diff` and
//! `.patch`: the unified diff (merge-base..head, `git diff` format) or one mail-formatted patch
//! per commit (`git format-patch`). Bounded like GitHub's: past `maxFiles` files or `maxBytes`
//! bytes the answer is 406 `{error: "too_large"}`, and nothing past the cap is kept, so this
//! call's memory follows the cap, not the pull request.

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Value, json};

use super::Res;
use super::api::{Out, blob_data, is_binary, oid};

/// GitHub's: a diff of more than 300 files isn't served.
const MAX_FILES: usize = 300;
/// The byte cap when the caller gives none.
const MAX_BYTES: usize = 3 << 20;
/// Most commits a `.patch` answer formats (GitHub's commit list for a pull request stops at 250).
const MAX_COMMITS: usize = 250;

struct Cap {
    files: usize,
    max_files: usize,
    max_bytes: usize,
    out: Vec<u8>,
}

/// Past the cap: nothing more is built.
struct TooLarge;

impl Cap {
    fn push(&mut self, s: &[u8]) -> Result<(), TooLarge> {
        if self.out.len() + s.len() > self.max_bytes {
            return Err(TooLarge);
        }
        self.out.extend_from_slice(s);
        Ok(())
    }
    fn file(&mut self) -> Result<(), TooLarge> {
        self.files += 1;
        if self.files > self.max_files { Err(TooLarge) } else { Ok(()) }
    }
}

fn short(id: &ObjectId) -> String {
    id.to_hex_with_len(7).to_string()
}

fn mode_of(m: gix::objs::tree::EntryMode) -> String {
    format!("{:o}", m.value())
}

/// One tree-to-tree diff in `git diff` form, appended to `cap`.
fn tree_diff(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId, cap: &mut Cap) -> Res<Result<(), TooLarge>> {
    use gix::diff::blob::{Algorithm, InternedInput, diff_with_slider_heuristics};
    use gix::object::tree::diff::ChangeDetached as C;
    let old_tree = match old {
        Some(id) => Some(g.find_tree(id)?),
        None => None,
    };
    let new_tree = g.find_tree(new)?;
    // The list stops once it passes what's left of the file cap: past it, nothing is built.
    let room = cap.max_files.saturating_sub(cap.files);
    let mut changes: Vec<C> = Vec::new();
    let walked = old_tree.unwrap_or_else(|| g.empty_tree()).changes()?.for_each_to_obtain_tree(&new_tree, |c| {
        if c.entry_mode().is_tree() {
            return Ok(std::ops::ControlFlow::Continue(()));
        }
        changes.push(c.detach());
        Ok(if changes.len() > room { std::ops::ControlFlow::Break(()) } else { std::ops::ControlFlow::Continue(()) })
    });
    if changes.len() > room {
        cap.files += changes.len();
        return Ok(Err(TooLarge));
    }
    walked?;
    changes.sort_by(|a, b| a.location().cmp(b.location()));
    for c in changes {
        if cap.file().is_err() {
            return Ok(Err(TooLarge));
        }
        let (from, to, head, (oid, omode), (nid, nmode)) = match c {
            C::Addition { location, entry_mode, id, .. } => {
                let p = location.to_string();
                (None, Some(p.clone()), format!("diff --git a/{p} b/{p}\nnew file mode {}\n", mode_of(entry_mode)), (None, entry_mode), (Some(id), entry_mode))
            }
            C::Deletion { location, entry_mode, id, .. } => {
                let p = location.to_string();
                (Some(p.clone()), None, format!("diff --git a/{p} b/{p}\ndeleted file mode {}\n", mode_of(entry_mode)), (Some(id), entry_mode), (None, entry_mode))
            }
            C::Modification { location, previous_entry_mode, previous_id, entry_mode, id, .. } => {
                let p = location.to_string();
                let mut h = format!("diff --git a/{p} b/{p}\n");
                if previous_entry_mode != entry_mode {
                    h.push_str(&format!("old mode {}\nnew mode {}\n", mode_of(previous_entry_mode), mode_of(entry_mode)));
                }
                (Some(p.clone()), Some(p), h, (Some(previous_id), previous_entry_mode), (Some(id), entry_mode))
            }
            C::Rewrite { source_location, source_entry_mode, source_id, entry_mode, id, location, copy, .. } => {
                let (s, p) = (source_location.to_string(), location.to_string());
                let verb = if copy { "copy" } else { "rename" };
                (Some(s.clone()), Some(p.clone()), format!("diff --git a/{s} b/{p}\n{verb} from {s}\n{verb} to {p}\n"), (Some(source_id), source_entry_mode), (Some(id), entry_mode))
            }
        };
        if cap.push(head.as_bytes()).is_err() {
            return Ok(Err(TooLarge));
        }
        if oid == nid {
            continue; // a pure rename or mode change
        }
        // Sized from the object headers before loading: a side far past the cap is never read.
        let size = |i: Option<ObjectId>, m: gix::objs::tree::EntryMode| -> Res<u64> {
            Ok(match i.filter(|_| !m.is_commit()) {
                Some(i) => g.find_header(i)?.size(),
                None => 0,
            })
        };
        if size(oid, omode)?.max(size(nid, nmode)?) > 4 * cap.max_bytes as u64 {
            return Ok(Err(TooLarge));
        }
        let od = oid.map(|i| blob_data(g, &i, omode)).transpose()?.unwrap_or_default();
        let nd = nid.map(|i| blob_data(g, &i, nmode)).transpose()?.unwrap_or_default();
        let null = ObjectId::null(g.object_hash());
        let index = format!(
            "index {}..{}{}\n",
            short(&oid.unwrap_or(null)),
            short(&nid.unwrap_or(null)),
            if oid.is_some() && nid.is_some() && omode == nmode { format!(" {}", mode_of(nmode)) } else { String::new() }
        );
        let a = from.as_ref().map_or("/dev/null".to_owned(), |p| format!("a/{p}"));
        let b = to.as_ref().map_or("/dev/null".to_owned(), |p| format!("b/{p}"));
        // A text blob far bigger than the cap: no diff of it fits in the answer that could be sent whole.
        if !is_binary(&od) && !is_binary(&nd) && od.len().max(nd.len()) > 4 * cap.max_bytes {
            return Ok(Err(TooLarge));
        }
        let body = if is_binary(&od) || is_binary(&nd) {
            format!("{index}Binary files {a} and {b} differ\n")
        } else {
            let input = InternedInput::new(od.as_slice(), nd.as_slice());
            let d = diff_with_slider_heuristics(Algorithm::Histogram, &input);
            format!("{index}--- {a}\n+++ {b}\n{}", hunks(&d, &input)?)
        };
        if cap.push(body.as_bytes()).is_err() {
            return Ok(Err(TooLarge));
        }
    }
    Ok(Ok(()))
}

/// gix writes a hunk range as `start,len` always, and an empty range at the line after; git writes
/// `start` alone for one line and an empty range at the line before (`-0,0` for a new file).
fn git_range(r: &str) -> String {
    let (start, len) = r.split_once(',').map_or((r, "1"), |(s, l)| (s, l));
    match (start.parse::<u64>(), len.parse::<u64>()) {
        (Ok(s), Ok(0)) => format!("{},0", s.saturating_sub(1)),
        (Ok(s), Ok(1)) => s.to_string(),
        _ => r.to_owned(),
    }
}

/// A diff's hunks as git writes them, three lines of context: every patch the engine answers with.
pub(crate) fn hunks(d: &gix::diff::blob::Diff, input: &gix::diff::blob::InternedInput<&[u8]>) -> std::io::Result<String> {
    use gix::diff::blob::{
        UnifiedDiff,
        unified_diff::{ConsumeBinaryHunk, ContextSize},
    };
    let made = UnifiedDiff::new(d, input, ConsumeBinaryHunk::new(String::new(), "\n"), ContextSize::symmetrical(3)).consume()?;
    Ok(git_hunks(&made))
}

fn git_hunks(h: &str) -> String {
    let mut out = String::with_capacity(h.len());
    for line in h.split_inclusive('\n') {
        let fixed = line.strip_prefix("@@ -").and_then(|rest| {
            let (ranges, tail) = rest.split_once(" @@")?;
            let (old, new) = ranges.split_once(" +")?;
            Some(format!("@@ -{} +{} @@{tail}", git_range(old), git_range(new)))
        });
        out.push_str(fixed.as_deref().unwrap_or(line));
    }
    out
}

/// `seconds` and `offset` (seconds east of UTC) as RFC 2822, as `git format-patch` writes `Date:`.
fn rfc2822(seconds: i64, offset: i32) -> String {
    let t = seconds + offset as i64;
    let (days, rem) = (t.div_euclid(86_400), t.rem_euclid(86_400));
    // Civil from days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    const WD: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MO: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let sign = if offset < 0 { '-' } else { '+' };
    let o = offset.abs();
    format!(
        "{}, {} {} {} {:02}:{:02}:{:02} {sign}{:02}{:02}",
        WD[days.rem_euclid(7) as usize],
        d,
        MO[(m - 1) as usize],
        y,
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        o / 3600,
        o % 3600 / 60
    )
}

fn too_large(cap: &Cap) -> Out {
    Out::Json(406, json!({"error": "too_large", "files": cap.files, "maxFiles": cap.max_files, "maxBytes": cap.max_bytes}))
}

/// `{head, base?, format: "diff" | "patch", maxFiles?, maxBytes?}` → the text (bytes), or 406
/// `{error: "too_large"}`. `diff`: merge-base(base, head)..head as one `git diff`. `patch`: each
/// non-merge commit in base..head, oldest first, as `git format-patch` writes it.
pub(crate) fn rawdiff(g: &gix::Repository, o: &Value) -> Res<Out> {
    let head = oid(o, "head")?;
    let base = if o.get("base").is_some_and(|b| !b.is_null()) { Some(oid(o, "base")?) } else { None };
    let mut cap = Cap {
        files: 0,
        max_files: o.get("maxFiles").and_then(Value::as_u64).map_or(MAX_FILES, |v| (v as usize).min(MAX_FILES)),
        max_bytes: o.get("maxBytes").and_then(Value::as_u64).map_or(MAX_BYTES, |v| (v as usize).min(MAX_BYTES)),
        out: Vec::new(),
    };
    let tree_of = |c: ObjectId| -> Res<ObjectId> { Ok(g.find_commit(c)?.tree_id()?.detach()) };
    if o.get("format").and_then(Value::as_str) != Some("patch") {
        let from = match base {
            Some(b) => match super::code::merge_base(g, b, head) {
                Ok(mb) => mb,
                Err(v) => return Ok(Out::Json(422, v)),
            },
            None => g.find_commit(head)?.parent_ids().next().map(|p| p.detach()),
        };
        let old = from.map(tree_of).transpose()?;
        return Ok(match tree_diff(g, old, tree_of(head)?, &mut cap)? {
            Ok(()) => Out::Bytes(cap.out, head.to_string()),
            Err(TooLarge) => too_large(&cap),
        });
    }
    let walk = g
        .rev_walk([head])
        .sorting(gix::revision::walk::Sorting::ByCommitTime(Default::default()))
        .with_hidden(base)
        .all()?;
    let mut ids = Vec::new();
    for info in walk {
        let info = info?;
        if info.parent_ids.len() > 1 {
            continue; // format-patch skips merges
        }
        ids.push(info.id);
        if ids.len() > MAX_COMMITS {
            return Ok(too_large(&cap));
        }
    }
    ids.reverse();
    let total = ids.len();
    for (i, id) in ids.into_iter().enumerate() {
        let c = g.find_commit(id)?;
        let d = c.decode()?;
        let a = d.author()?;
        let t = a.time()?;
        let msg = d.message.to_str_lossy();
        let (subject, body) = msg.split_once('\n').map_or((msg.trim(), ""), |(s, b)| (s.trim(), b.trim()));
        let n = if total > 1 { format!("[PATCH {}/{total}]", i + 1) } else { "[PATCH]".to_owned() };
        let mut head_text = format!(
            "From {id} Mon Sep 17 00:00:00 2001\nFrom: {} <{}>\nDate: {}\nSubject: {n} {subject}\n\n",
            a.name.to_str_lossy(),
            a.email.to_str_lossy(),
            rfc2822(t.seconds, t.offset)
        );
        if !body.is_empty() {
            head_text.push_str(body);
            head_text.push('\n');
        }
        head_text.push_str("---\n\n");
        if cap.push(head_text.as_bytes()).is_err() {
            return Ok(too_large(&cap));
        }
        let parent = d.parents().next();
        let old = parent.map(tree_of).transpose()?;
        if tree_diff(g, old, d.tree(), &mut cap)?.is_err() || cap.push(b"-- \ngithost\n\n").is_err() {
            return Ok(too_large(&cap));
        }
    }
    Ok(Out::Bytes(cap.out, head.to_string()))
}

#[cfg(test)]
mod tests {
    use super::{git_hunks, rfc2822};

    #[test]
    fn hunk_headers_as_git_writes_them() {
        assert_eq!(git_hunks("@@ -1,0 +1,2 @@\n+a\n+b\n"), "@@ -0,0 +1,2 @@\n+a\n+b\n");
        assert_eq!(git_hunks("@@ -2,1 +2,1 @@ fn x\n-a\n+b\n"), "@@ -2 +2 @@ fn x\n-a\n+b\n");
        assert_eq!(git_hunks("@@ -1,2 +1,0 @@ fn x\n"), "@@ -1,2 +0,0 @@ fn x\n");
        assert_eq!(git_hunks(" @@ -1,0 +1,1 @@\n"), " @@ -1,0 +1,1 @@\n");
        assert_eq!(git_hunks("@@ -1,3 +1,4 @@\n"), "@@ -1,3 +1,4 @@\n");
    }

    #[test]
    fn dates_as_format_patch_writes_them() {
        assert_eq!(rfc2822(0, 0), "Thu, 1 Jan 1970 00:00:00 +0000");
        assert_eq!(rfc2822(1_700_000_000, 3600), "Tue, 14 Nov 2023 23:13:20 +0100");
        assert_eq!(rfc2822(1_700_000_000, -5 * 3600 - 1800), "Tue, 14 Nov 2023 16:43:20 -0530");
    }
}
