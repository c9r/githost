//! Review-comment support: GitHub's `diff_hunk` and `position` for a comment anchored to a line
//! of a file's diff, and applying suggestions (line-range replacements) as one commit on a
//! review's head. Pure object work on a `gix::Repository`, like `merge.rs`.

use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};

use super::Res;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// The head's version of the file (added or context lines).
    Right,
    /// The base's version (deleted or context lines).
    Left,
}

impl Side {
    pub fn parse(s: Option<&str>) -> Res<Side> {
        match s.unwrap_or("RIGHT") {
            "RIGHT" | "right" => Ok(Side::Right),
            "LEFT" | "left" => Ok(Side::Left),
            s => Err(format!("unknown side {s:?}").into()),
        }
    }
}

/// The blob at `path` in `commit` (empty if absent, not a file, or no commit).
fn file_at(
    g: &gix::Repository,
    commit: Option<ObjectId>,
    path: &str,
) -> Res<Option<(Vec<u8>, gix::objs::tree::EntryMode)>> {
    let Some(c) = commit else { return Ok(None) };
    let root = g.find_commit(c)?.tree()?;
    match root.lookup_entry_by_path(path)? {
        Some(e) if e.mode().is_blob() || e.mode().is_link() => {
            Ok(Some((g.find_blob(e.object_id())?.data.clone(), e.mode())))
        }
        _ => Ok(None),
    }
}

/// Lines `start..=end` (1-based) of `path` in `commit`, without the last line's ending; None if
/// the file or the range isn't there.
pub fn lines_at(
    g: &gix::Repository,
    commit: ObjectId,
    path: &str,
    start: usize,
    end: usize,
) -> Res<Option<String>> {
    let Some((data, _)) = file_at(g, Some(commit), path)? else {
        return Ok(None);
    };
    let lines: Vec<&[u8]> = data.split_inclusive(|b| *b == b'\n').collect();
    if start == 0 || end < start || end > lines.len() {
        return Ok(None);
    }
    let text = lines[start - 1..end].concat();
    let text = text.strip_suffix(b"\n").unwrap_or(&text);
    let text = text.strip_suffix(b"\r").unwrap_or(text);
    Ok(Some(String::from_utf8_lossy(text).into_owned()))
}

/// The unified diff of one file with 3 lines of context, as `git diff` and the diff API show it:
/// hunks only, no file headers. None for binary files.
pub fn unified(old: &[u8], new: &[u8]) -> Option<String> {
    use gix::diff::blob::{
        Algorithm, InternedInput, UnifiedDiff, diff_with_slider_heuristics,
        unified_diff::{ConsumeBinaryHunk, ContextSize},
    };
    let binary = |d: &[u8]| d[..d.len().min(8000)].contains(&0);
    if binary(old) || binary(new) {
        return None;
    }
    let input = InternedInput::new(old, new);
    let d = diff_with_slider_heuristics(Algorithm::Histogram, &input);
    let patch = UnifiedDiff::new(
        &d,
        &input,
        ConsumeBinaryHunk::new(String::new(), "\n"),
        ContextSize::symmetrical(3),
    )
    .consume()
    .ok()?;
    Some(
        patch.lines().map(git_header).collect::<Vec<_>>().join("\n")
            + if patch.ends_with('\n') { "\n" } else { "" },
    )
}

/// gix writes an empty side as `-1,0`; git (and so GitHub's diff_hunk) writes the line before:
/// `-0,0`, `+3,0`.
fn git_header(l: &str) -> std::borrow::Cow<'_, str> {
    let Some(rest) = l.strip_prefix("@@ ") else {
        return l.into();
    };
    let Some((ranges, tail)) = rest.split_once(" @@") else {
        return l.into();
    };
    let fix = |r: &str| match r.split_once(',') {
        Some((start, "0")) => {
            let (sign, n) = start.split_at(1);
            format!(
                "{sign}{},0",
                n.parse::<u32>().map(|n| n.saturating_sub(1)).unwrap_or(0)
            )
        }
        _ => r.to_owned(),
    };
    let r: Vec<String> = ranges.split(' ').map(fix).collect();
    format!("@@ {} @@{tail}", r.join(" ")).into()
}

/// GitHub's `diff_hunk` (the hunk header through the commented line) and `position` (lines below
/// the file's first `@@` header; later headers count) for `line` on `side` of `patch`.
pub fn hunk_for(patch: &str, line: u32, side: Side) -> Option<(String, u32)> {
    let lines: Vec<&str> = patch.lines().collect();
    let (mut old, mut new) = (0u32, 0u32);
    let mut start = None;
    for (i, l) in lines.iter().enumerate() {
        if let Some(h) = l.strip_prefix("@@ ") {
            // "@@ -a[,b] +c[,d] @@ …"
            let mut it = h.split(' ');
            let num = |s: Option<&str>, p: char| -> Option<u32> {
                s?.strip_prefix(p)?.split(',').next()?.parse().ok()
            };
            old = num(it.next(), '-')?;
            new = num(it.next(), '+')?;
            start = Some(i);
            continue;
        }
        let s = start?;
        let (is_old, is_new) = match l.as_bytes().first() {
            Some(b' ') | None => (true, true),
            Some(b'-') => (true, false),
            Some(b'+') => (false, true),
            _ => continue, // "\ No newline at end of file"
        };
        let hit = match side {
            Side::Right => is_new && new == line,
            Side::Left => is_old && old == line,
        };
        if hit {
            return Some((lines[s..=i].join("\n"), i as u32));
        }
        if is_old {
            old += 1;
        }
        if is_new {
            new += 1;
        }
    }
    None
}

/// The diff hunk and position of a comment on `path` at `line`/`side` of base..head, or None
/// if that line isn't in the diff.
pub fn hunk(
    g: &gix::Repository,
    base: Option<ObjectId>,
    head: ObjectId,
    path: &str,
    line: u32,
    side: Side,
) -> Res<Option<(String, u32)>> {
    let old = file_at(g, base, path)?.map(|f| f.0).unwrap_or_default();
    let new = file_at(g, Some(head), path)?
        .map(|f| f.0)
        .unwrap_or_default();
    Ok(unified(&old, &new).and_then(|p| hunk_for(&p, line, side)))
}

pub struct Edit {
    pub path: String,
    /// 1-based, inclusive, in the head's version of the file.
    pub start: usize,
    pub end: usize,
    pub replacement: String,
    /// The lines the suggester saw (without their final newline); if given, they must still be
    /// there on the head.
    pub expected: Option<String>,
}

pub struct Who {
    pub name: String,
    pub email: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Applied {
    Commit(ObjectId),
    /// The file is missing, the range is outside it, two edits overlap, or `expected` no longer
    /// matches: the suggestion is outdated.
    Conflict {
        path: String,
        reason: String,
    },
}

/// Replace lines `start..=end` (1-based) of `data`. The replacement is the suggestion body: its
/// lines replace the range, keeping the file's line ending (CRLF if the range used it).
fn splice(data: &[u8], e: &Edit) -> Result<Vec<u8>, String> {
    let mut lines: Vec<&[u8]> = data.split_inclusive(|b| *b == b'\n').collect();
    if e.start == 0 || e.end < e.start || e.end > lines.len() {
        return Err(format!(
            "lines {}-{} are outside the file ({} lines)",
            e.start,
            e.end,
            lines.len()
        ));
    }
    let old = &lines[e.start - 1..e.end];
    if let Some(want) = &e.expected {
        let have = old.concat();
        let have = have.strip_suffix(b"\n").unwrap_or(&have);
        let have = have.strip_suffix(b"\r").unwrap_or(have);
        let norm = |b: &[u8]| b.replace(b"\r\n", b"\n");
        if norm(have) != norm(want.as_bytes()) {
            return Err("the lines changed since the suggestion was made".into());
        }
    }
    let last = old[old.len() - 1];
    let eol: &[u8] = if last.ends_with(b"\r\n") {
        b"\r\n"
    } else if last.ends_with(b"\n") {
        b"\n"
    } else {
        b""
    };
    let body = e.replacement.strip_suffix('\n').unwrap_or(&e.replacement);
    let mut new = Vec::new();
    if !e.replacement.is_empty() {
        let crlf = eol == b"\r\n";
        for (i, l) in body.split('\n').enumerate() {
            if i > 0 {
                new.extend_from_slice(if crlf { b"\r\n" } else { b"\n" });
            }
            new.extend_from_slice(l.strip_suffix('\r').unwrap_or(l).as_bytes());
        }
        new.extend_from_slice(eol);
    }
    let tail: Vec<&[u8]> = lines.split_off(e.end);
    lines.truncate(e.start - 1);
    let mut out = lines.concat();
    out.extend_from_slice(&new);
    out.extend_from_slice(&tail.concat());
    Ok(out)
}

/// Apply `edits` to `head` as one commit (author and committer: `by`; a `Co-authored-by:`
/// trailer per co-author not `by`). Edits to one file apply bottom-up so line numbers hold.
pub fn apply(
    g: &gix::Repository,
    head: ObjectId,
    edits: &[Edit],
    message: &str,
    by: &Who,
    co: &[Who],
    now: i64,
) -> Res<Applied> {
    let tree = g.find_commit(head)?.tree_id()?.detach();
    let mut editor = g.edit_tree(tree)?;
    let mut paths: Vec<&str> = edits.iter().map(|e| e.path.as_str()).collect();
    paths.sort();
    paths.dedup();
    for path in paths {
        let Some((mut data, mode)) = file_at(g, Some(head), path)? else {
            return Ok(Applied::Conflict {
                path: path.into(),
                reason: "no such file on the head".into(),
            });
        };
        let mut mine: Vec<&Edit> = edits.iter().filter(|e| e.path == path).collect();
        mine.sort_by_key(|e| std::cmp::Reverse(e.start));
        for w in mine.windows(2) {
            if w[1].end >= w[0].start {
                return Ok(Applied::Conflict {
                    path: path.into(),
                    reason: "suggestions overlap".into(),
                });
            }
        }
        for e in mine {
            match splice(&data, e) {
                Ok(d) => data = d,
                Err(reason) => {
                    return Ok(Applied::Conflict {
                        path: path.into(),
                        reason,
                    });
                }
            }
        }
        let blob = g.write_blob(&data)?.detach();
        editor.upsert(path, mode.kind(), blob)?;
    }
    let new_tree = editor.write()?.detach();
    let mut msg = message.trim_end().to_owned();
    let trailers: Vec<String> = co
        .iter()
        .filter(|c| c.email != by.email)
        .map(|c| format!("Co-authored-by: {} <{}>", c.name, c.email))
        .fold(Vec::new(), |mut v, t| {
            if !v.contains(&t) {
                v.push(t);
            }
            v
        });
    if !trailers.is_empty() {
        msg.push_str("\n\n");
        msg.push_str(&trailers.join("\n"));
    }
    msg.push('\n');
    let sig = gix::actor::Signature {
        name: by.name.as_str().into(),
        email: by.email.as_str().into(),
        time: gix::date::Time::new(now, 0),
    };
    let c = gix::objs::Commit {
        tree: new_tree,
        parents: vec![head].into(),
        author: sig.clone(),
        committer: sig,
        encoding: None,
        message: BString::from(msg),
        extra_headers: Vec::new(),
    };
    Ok(Applied::Commit(g.write_object(&c)?.detach()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PATCH: &str = "@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n d\n@@ -10,3 +10,4 @@\n x\n y\n+z\n w\n";

    #[test]
    fn hunk_and_position_match_github() {
        assert_eq!(
            hunk_for(PATCH, 2, Side::Right),
            Some(("@@ -1,4 +1,4 @@\n a\n-b\n+B".into(), 3))
        );
        assert_eq!(
            hunk_for(PATCH, 2, Side::Left),
            Some(("@@ -1,4 +1,4 @@\n a\n-b".into(), 2))
        );
        assert_eq!(hunk_for(PATCH, 1, Side::Right).unwrap().1, 1);
        // The second header counts as a line for position.
        assert_eq!(
            hunk_for(PATCH, 12, Side::Right),
            Some(("@@ -10,3 +10,4 @@\n x\n y\n+z".into(), 9))
        );
        assert_eq!(
            hunk_for(PATCH, 12, Side::Left).unwrap().0,
            "@@ -10,3 +10,4 @@\n x\n y\n+z\n w"
        );
        assert_eq!(
            hunk_for(PATCH, 7, Side::Right),
            None,
            "line not in the diff"
        );
    }

    #[test]
    fn hunk_from_objects() {
        let r = Repo::new("hunk");
        let base = r.commit("f.txt", "1\n2\n3\n4\n5\n6\n7\n8\n", "base");
        let head = r.commit("f.txt", "1\n2\n3\n4\nFIVE\n6\n7\n8\n", "five");
        let g = r.open();
        let (h, pos) = hunk(&g, Some(base), head, "f.txt", 5, Side::Right)
            .unwrap()
            .unwrap();
        assert_eq!(h, "@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+FIVE");
        assert_eq!(pos, 5);
        // A new file: everything is one hunk against the empty side.
        let (h, _) = hunk(&g, None, head, "f.txt", 2, Side::Right)
            .unwrap()
            .unwrap();
        assert_eq!(h, "@@ -0,0 +1,8 @@\n+1\n+2");
    }

    fn edit(
        path: &str,
        start: usize,
        end: usize,
        replacement: &str,
        expected: Option<&str>,
    ) -> Edit {
        Edit {
            path: path.into(),
            start,
            end,
            replacement: replacement.into(),
            expected: expected.map(Into::into),
        }
    }

    #[test]
    fn headers_follow_git_for_empty_sides() {
        assert_eq!(git_header("@@ -1,0 +1,8 @@"), "@@ -0,0 +1,8 @@");
        assert_eq!(git_header("@@ -1,2 +1,0 @@ fn x"), "@@ -1,2 +0,0 @@ fn x");
        assert_eq!(git_header(" @@ -1,0"), " @@ -1,0");
    }

    #[test]
    fn splice_replaces_lines_keeping_endings() {
        let s = |d: &str, e: Edit| String::from_utf8(splice(d.as_bytes(), &e).unwrap()).unwrap();
        assert_eq!(
            s("a\nb\nc\n", edit("f", 2, 2, "B\n", Some("b"))),
            "a\nB\nc\n"
        );
        assert_eq!(
            s("a\nb\nc\n", edit("f", 2, 3, "X\nY\nZ", None)),
            "a\nX\nY\nZ\n"
        );
        assert_eq!(s("a\nb\nc", edit("f", 3, 3, "C", None)), "a\nb\nC");
        assert_eq!(
            s("a\r\nb\r\nc\r\n", edit("f", 1, 2, "x\ny\n", Some("a\nb"))),
            "x\r\ny\r\nc\r\n"
        );
        assert_eq!(
            s("a\nb\nc\n", edit("f", 2, 2, "", None)),
            "a\nc\n",
            "empty suggestion deletes"
        );
        assert!(splice(b"a\nb\n", &edit("f", 2, 3, "x", None)).is_err());
        assert!(splice(b"a\nb\n", &edit("f", 2, 2, "x", Some("not b"))).is_err());
    }

    #[test]
    fn apply_commits_on_the_head_with_co_authors() {
        let r = Repo::new("apply");
        r.commit("f.txt", "1\n2\n3\n4\n", "base");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(r.dir.join("f.txt"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        r.git(&["commit", "-qam", "exec"]);
        let head = r.commit("g.txt", "g\n", "g");
        let g = r.open();
        let by = Who {
            name: "alice".into(),
            email: "alice@githost".into(),
        };
        let co = [
            Who {
                name: "rita".into(),
                email: "rita@githost".into(),
            },
            Who {
                name: "alice".into(),
                email: "alice@githost".into(),
            },
        ];
        let edits = [
            edit("f.txt", 1, 1, "ONE", Some("1")),
            edit("f.txt", 3, 4, "THREE-FOUR\n", None),
            edit("g.txt", 1, 1, "G", None),
        ];
        let Applied::Commit(c) = apply(
            &g,
            head,
            &edits,
            "Apply suggestions from code review",
            &by,
            &co,
            1_700_000_000,
        )
        .unwrap() else {
            panic!("conflict")
        };
        assert_eq!(
            r.git(&["show", &format!("{c}:f.txt")]),
            "ONE\n2\nTHREE-FOUR"
        );
        assert_eq!(r.git(&["show", &format!("{c}:g.txt")]), "G");
        assert_eq!(
            r.git(&["ls-tree", &c.to_string(), "f.txt"])
                .split(' ')
                .next()
                .unwrap(),
            "100755",
            "mode kept"
        );
        assert_eq!(
            r.git(&["show", "-s", "--format=%P|%an|%cn", &c.to_string()]),
            format!("{head}|alice|alice")
        );
        assert_eq!(
            r.git(&["show", "-s", "--format=%B", &c.to_string()]),
            "Apply suggestions from code review\n\nCo-authored-by: rita <rita@githost>"
        );
        // The lines a suggestion was written against, read from its commit.
        assert_eq!(
            lines_at(&g, head, "f.txt", 2, 3).unwrap().as_deref(),
            Some("2\n3")
        );
        assert_eq!(
            lines_at(&g, head, "f.txt", 4, 5).unwrap(),
            None,
            "past the end"
        );
        assert_eq!(lines_at(&g, head, "nope", 1, 1).unwrap(), None);
        // Outdated, overlapping, missing.
        let out = apply(
            &g,
            c,
            &[edit("f.txt", 1, 1, "x", Some("1"))],
            "m",
            &by,
            &[],
            0,
        )
        .unwrap();
        assert!(
            matches!(out, Applied::Conflict { ref path, .. } if path == "f.txt"),
            "{out:?}"
        );
        let out = apply(
            &g,
            c,
            &[
                edit("f.txt", 1, 2, "x", None),
                edit("f.txt", 2, 3, "y", None),
            ],
            "m",
            &by,
            &[],
            0,
        )
        .unwrap();
        assert!(
            matches!(out, Applied::Conflict { ref reason, .. } if reason.contains("overlap")),
            "{out:?}"
        );
        let out = apply(
            &g,
            c,
            &[edit("nope.txt", 1, 1, "x", None)],
            "m",
            &by,
            &[],
            0,
        )
        .unwrap();
        assert!(matches!(out, Applied::Conflict { .. }), "{out:?}");
    }

    #[test]
    fn mergeability_per_method() {
        use super::super::api::{Out, mergeability};
        use serde_json::json;
        // topic: commit 1 edits line 2, commit 2 reverts it; main also edits line 2. The net
        // change of topic is nothing on line 2, so a merge is clean, but replaying commit 1 alone
        // conflicts: rebase conflicts where merge and squash don't.
        let r = Repo::new("mergeability");
        r.commit("a.txt", "1\n2\n3\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let first = r.commit("a.txt", "1\nTOPIC\n3\n", "edit");
        let topic = r.commit("a.txt", "1\n2\n3\nadded\n", "revert and add");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.txt", "1\nMAIN\n3\n", "main edit");
        let ask = |ours: ObjectId, theirs: ObjectId| match mergeability(
            &crate::upload_tests::cfg("http://127.0.0.1:9"),
            "r",
            r.open(),
            &json!({"ours": ours.to_string(), "theirs": theirs.to_string()}),
            None,
        )
        .unwrap()
        {
            Out::Json(200, v) => v,
            o => panic!("{o:?}"),
        };
        let v = ask(main, topic);
        assert_eq!(v["merge"], json!({"state": "clean", "conflicts": [], "conflictsTotal": 0}));
        assert_eq!(v["squash"], json!({"state": "clean", "conflicts": [], "conflictsTotal": 0}));
        assert_eq!(
            v["rebase"],
            json!({"state": "conflict", "conflicts": ["a.txt"], "conflictsTotal": 1, "conflictCommit": first.to_string()})
        );
        let base = ObjectId::from_hex(r.git(&["rev-parse", "main~1"]).as_bytes()).unwrap();
        let v = ask(base, topic);
        assert_eq!(
            [
                &v["merge"]["state"],
                &v["squash"]["state"],
                &v["rebase"]["state"]
            ],
            ["fast-forward", "clean", "fast-forward"]
        );
        assert_eq!(ask(topic, base)["rebase"]["state"], "up-to-date");
        // `size: true`: merge-base(main, topic)..topic, two commits, one file with one line added, whatever main did.
        let sized = match mergeability(
            &crate::upload_tests::cfg("http://127.0.0.1:9"),
            "r",
            r.open(),
            &json!({"ours": main.to_string(), "theirs": topic.to_string(), "methods": ["merge"], "size": true}),
            None,
        )
        .unwrap()
        {
            Out::Json(200, v) => v,
            o => panic!("{o:?}"),
        };
        assert_eq!(sized["size"], json!({"commits": 2, "files": 1, "additions": 1, "deletions": 0, "base": base.to_string()}));
        assert!(sized.get("rebase").is_none());
    }

    use super::super::merge::tests::Repo;
}
