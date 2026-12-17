//! A three-way merge of one text, by lines, as git's `merge-file` does it: the wiki's merge on
//! save (program#395). `base` is the page the editor read, `ours` the editor's save, `theirs` the
//! page as it is now. Edits to different lines land as one text; lines both sides changed, and
//! changed differently, come back as passages instead, for the editor to show side by side.
//!
//! The code action `merge3` (code.rs): `{base: oid | null, theirs: oid, ours: base64}`, the
//! blobs read here by id, so the wiki's save is one engine call.
//!
//! The diffs are gix's own (imara-diff through gix::diff::blob, Myers, without the slider
//! heuristic, as `git merge-file` diffs). Grouping them into regions follows gix-merge's text
//! driver (gix-merge 0.24, `blob/builtin_driver/text/utils.rs`, MIT OR Apache-2.0), itself a port
//! of git's xdl_merge, rather than calling it: its `Merge` answers only with conflict markers in
//! the text, where the editor wants each passage as data, and parsing markers back out of a page
//! that may contain marker-like lines would be guessing.
//!
//! What follows from git's rules (each is a test below):
//! - Edits to lines with at least one unchanged line between them merge.
//! - Edits that touch, with no unchanged line between them, conflict (git's rule too).
//! - Both sides inserting at the same point conflict, unless they insert the same lines.
//! - The same change on both sides is taken once.
//! - A line is its bytes, ending included: "a\r\n", "a\n" and a final "a" are three different
//!   lines, so changing line endings or the final newline is an edit like any other.
//!
//! A passage is a region before git's conflict-style refinement: the whole stretch of base both
//! sides changed, and what each side made of it (what `git merge-file --diff3` shows between its
//! markers). That keeps `base`, `theirs` and `ours` aligned, so the three read as one passage.

use std::ops::Range;

use base64::Engine;
use gix::diff::blob::{Algorithm, Diff, InternedInput, Token, sources::byte_lines};
use serde::Serialize;
use serde_json::{Value, json};

use crate::api::Out;
use crate::Res;

/// The largest text merged, per side: a wiki page's limit.
pub const MAX_BYTES: usize = 1 << 20;

/// A stretch both sides changed differently.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Passage {
    /// Its first line in `theirs`, 1-based. Where `theirs` deleted it, the line after the
    /// deletion (one past the end, when the deletion was at the end).
    pub line: usize,
    /// Its first line in the draft, 1-based, and how many lines it has there (ours').
    #[serde(rename = "draftLine")]
    pub draft_line: usize,
    #[serde(rename = "draftLines")]
    pub draft_lines: usize,
    pub base: String,
    pub theirs: String,
    pub ours: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Merge3 {
    Merged(Vec<u8>),
    /// The passages, and the draft: the merge as far as it goes, theirs' changes where they don't
    /// overlap ours and ours everywhere else, each passage as ours has it. No conflict markers.
    Conflicts { draft: Vec<u8>, passages: Vec<Passage> },
}

struct Hunk {
    before: Range<usize>,
    after: Range<usize>,
    ours: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Pick {
    Ours,
    Theirs,
    Conflict,
}

/// One stretch of base either side changed, in each text's lines.
struct Region {
    base: Range<usize>,
    ours: Range<usize>,
    theirs: Range<usize>,
    pick: Pick,
}

fn hunks(input: &InternedInput<&[u8]>, ours: bool, out: &mut Vec<Hunk>) {
    let mut diff = Diff::compute(Algorithm::Myers, input);
    // The indent heuristic slides hunks, and can slide overlapping edits apart and hide a conflict.
    diff.postprocess_no_heuristic(input);
    out.extend(diff.hunks().map(|h| Hunk { before: h.before.start as usize..h.before.end as usize, after: h.after.start as usize..h.after.end as usize, ours }));
}

/// Group both sides' hunks into regions: hunks whose base ranges overlap or touch are one region.
fn regions(mut hunks: Vec<Hunk>, ours: &[Token], theirs: &[Token]) -> Vec<Region> {
    hunks.sort_by_key(|h| h.before.start);
    let mut hunks = hunks.into_iter().peekable();
    let mut out = Vec::new();
    let (mut base_end, mut ours_end, mut theirs_end) = (0, 0, 0);
    while let Some(first) = hunks.next() {
        let start = first.before.start;
        let gap = start - base_end;
        let (ours_start, theirs_start) = (ours_end + gap, theirs_end + gap);
        let mut end = first.before.end;
        let mut group = vec![first];
        // Touching base ranges conflict too, as in git, insertions at a deletion's edge included.
        while let Some(h) = hunks.next_if(|h| h.before.start <= end) {
            end = end.max(h.before.end);
            group.push(h);
        }
        ours_end = ours_start + end - start;
        theirs_end = theirs_start + end - start;
        let (mut ours_changed, mut theirs_changed) = (false, false);
        for h in group {
            let (side_end, changed) = if h.ours { (&mut ours_end, &mut ours_changed) } else { (&mut theirs_end, &mut theirs_changed) };
            *side_end = *side_end + h.after.len() - h.before.len();
            *changed = true;
        }
        let (o, t) = (ours_start..ours_end, theirs_start..theirs_end);
        let pick = if !ours_changed {
            Pick::Theirs
        } else if !theirs_changed || ours[o.clone()] == theirs[t.clone()] {
            Pick::Ours
        } else {
            Pick::Conflict
        };
        out.push(Region { base: start..end, ours: o, theirs: t, pick });
        base_end = end;
    }
    out
}

fn text(input: &InternedInput<&[u8]>, tokens: &[Token]) -> String {
    let mut b = Vec::new();
    write(input, tokens, &mut b);
    String::from_utf8_lossy(&b).into_owned()
}

fn write(input: &InternedInput<&[u8]>, tokens: &[Token], out: &mut Vec<u8>) {
    for t in tokens {
        out.extend_from_slice(input.interner[*t]);
    }
}

/// Merge base→ours and base→theirs. An error only for a side over [`MAX_BYTES`].
pub fn merge3(base: &[u8], ours: &[u8], theirs: &[u8]) -> Result<Merge3, String> {
    if base.len().max(ours.len()).max(theirs.len()) > MAX_BYTES {
        return Err(format!("a text over {MAX_BYTES} bytes"));
    }
    let mut input = InternedInput::default();
    input.update_before(byte_lines(base));
    input.update_after(byte_lines(ours));
    let mut hs = Vec::new();
    hunks(&input, true, &mut hs);
    let ours_tokens = std::mem::take(&mut input.after);
    input.update_after(byte_lines(theirs));
    hunks(&input, false, &mut hs);
    let theirs_tokens = &input.after;
    let regions = regions(hs, &ours_tokens, theirs_tokens);

    // One pass writes the text: theirs where only they changed, ours elsewhere. Without passages
    // it's the merge; with them, the draft. Lines are counted as they're written, for draftLine.
    let mut out = Vec::with_capacity(ours.len().max(theirs.len()));
    let mut lines = 0;
    let mut passages = Vec::new();
    let mut at = 0;
    for r in &regions {
        write(&input, &ours_tokens[at..r.ours.start], &mut out);
        lines += r.ours.start - at;
        match r.pick {
            Pick::Theirs => {
                write(&input, &theirs_tokens[r.theirs.clone()], &mut out);
                lines += r.theirs.len();
            }
            pick => {
                if pick == Pick::Conflict {
                    passages.push(Passage {
                        line: r.theirs.start + 1,
                        draft_line: lines + 1,
                        draft_lines: r.ours.len(),
                        base: text(&input, &input.before[r.base.clone()]),
                        theirs: text(&input, &theirs_tokens[r.theirs.clone()]),
                        ours: text(&input, &ours_tokens[r.ours.clone()]),
                    });
                }
                write(&input, &ours_tokens[r.ours.clone()], &mut out);
                lines += r.ours.len();
            }
        }
        at = r.ours.end;
    }
    write(&input, &ours_tokens[at..], &mut out);
    if !passages.is_empty() {
        return Ok(Merge3::Conflicts { draft: out, passages });
    }
    Ok(Merge3::Merged(out))
}

/// The action: `{base: oid | null, theirs: oid, ours: base64}` → 200 `{merged: base64}` or
/// `{draft: base64, passages: [{line, draftLine, draftLines, base, theirs, ours}]}`; 413 for a side over [`MAX_BYTES`] (a blob refused
/// from its header, before it's inflated), 404 for an id that isn't a blob here, 400 for bad params.
/// `base` null is an empty base: a page both sides added.
///
/// The blobs' text comes back (in passages, or merged), so an id a client supplied must be checked
/// as readable by the caller: listed in the request's `readable.ids` (code.rs), or resolved by the
/// caller from the page's own history. This action reads whatever id it's given.
pub(crate) fn action(g: &gix::Repository, o: &Value) -> Res<Out> {
    let bad = |m: &str| Ok(Out::Json(400, json!({"error": m})));
    let Some(ours) = o.get("ours").and_then(Value::as_str) else { return bad("ours is the saved text, in base64") };
    // Refused before decoding: base64 is 4 bytes for every 3.
    if ours.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Ok(too_large("ours"));
    }
    let Ok(ours) = base64::engine::general_purpose::STANDARD.decode(ours) else { return bad("ours is the saved text, in base64") };
    if ours.len() > MAX_BYTES {
        return Ok(too_large("ours"));
    }
    let blob = |key: &str| -> Res<Result<Vec<u8>, Out>> {
        let Some(id) = o.get(key).and_then(Value::as_str).and_then(|s| gix::ObjectId::from_hex(s.as_bytes()).ok()) else {
            return Ok(Err(Out::Json(400, json!({"error": format!("{key} is a blob id")}))));
        };
        // Only a missing object is a 404; a pack that can't be read is the engine's fault (500).
        match g.try_find_header(id)? {
            Some(h) if h.kind() == gix::object::Kind::Blob => {
                if h.size() > MAX_BYTES as u64 {
                    return Ok(Err(too_large(key)));
                }
            }
            _ => return Ok(Err(crate::api::not_found("blob"))),
        }
        Ok(Ok(g.find_blob(id)?.detach().data))
    };
    let base = match o.get("base") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(_)) => match blob("base")? {
            Ok(b) => b,
            Err(out) => return Ok(out),
        },
        Some(_) => return bad("base is a blob id, or null for none"),
    };
    if !o.get("theirs").is_some_and(Value::is_string) {
        return bad("theirs is a blob id");
    }
    let theirs = match blob("theirs")? {
        Ok(b) => b,
        Err(out) => return Ok(out),
    };
    Ok(match merge3(&base, &ours, &theirs)? {
        Merge3::Merged(m) => Out::Json(200, json!({"merged": crate::code::base64(&m)})),
        Merge3::Conflicts { draft, passages } => Out::Json(200, json!({"passages": passages, "draft": crate::code::base64(&draft)})),
    })
}

fn too_large(side: &str) -> Out {
    Out::Json(413, json!({"error": format!("{side} is over {MAX_BYTES} bytes: a page merges up to 1 MiB")}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merged(base: &str, ours: &str, theirs: &str) -> String {
        match merge3(base.as_bytes(), ours.as_bytes(), theirs.as_bytes()).unwrap() {
            Merge3::Merged(m) => String::from_utf8(m).unwrap(),
            Merge3::Conflicts { passages, .. } => panic!("conflicts: {passages:?}"),
        }
    }

    fn passages(base: &str, ours: &str, theirs: &str) -> Vec<Passage> {
        match merge3(base.as_bytes(), ours.as_bytes(), theirs.as_bytes()).unwrap() {
            Merge3::Merged(m) => panic!("merged: {:?}", String::from_utf8_lossy(&m)),
            Merge3::Conflicts { passages, .. } => passages.into_iter().map(|p| Passage { draft_line: 0, draft_lines: 0, ..p }).collect(),
        }
    }

    fn p(line: usize, base: &str, theirs: &str, ours: &str) -> Passage {
        Passage { line, draft_line: 0, draft_lines: 0, base: base.into(), theirs: theirs.into(), ours: ours.into() }
    }

    #[test]
    fn unchanged_and_one_sided() {
        let b = "a\nb\nc\n";
        assert_eq!(merged(b, b, b), b);
        assert_eq!(merged(b, "a\nB\nc\n", b), "a\nB\nc\n");
        assert_eq!(merged(b, b, "a\nB\nc\n"), "a\nB\nc\n");
        assert_eq!(merged("", "x\n", ""), "x\n");
        assert_eq!(merged(b, "", b), "");
    }

    #[test]
    fn separate_edits_merge() {
        let b = "1\n2\n3\n4\n5\n";
        assert_eq!(merged(b, "ONE\n2\n3\n4\n5\n", "1\n2\n3\n4\nFIVE\n"), "ONE\n2\n3\n4\nFIVE\n");
        // One unchanged line between the edits is enough.
        assert_eq!(merged(b, "1\nTWO\n3\n4\n5\n", "1\n2\n3\nFOUR\n5\n"), "1\nTWO\n3\nFOUR\n5\n");
        // Insertions and deletions far apart.
        assert_eq!(merged(b, "0\n1\n2\n3\n4\n5\n", "1\n2\n3\n4\n"), "0\n1\n2\n3\n4\n");
    }

    #[test]
    fn adjacent_edits_conflict() {
        // Lines 2 and 3 are different lines, but touch: git refuses these too.
        let b = "1\n2\n3\n4\n";
        assert_eq!(passages(b, "1\nTWO\n3\n4\n", "1\n2\nTHREE\n4\n"), vec![p(2, "2\n3\n", "2\nTHREE\n", "TWO\n3\n")]);
    }

    #[test]
    fn overlapping_edits_conflict() {
        let b = "1\n2\n3\n";
        assert_eq!(passages(b, "1\nours\n3\n", "1\ntheirs\n3\n"), vec![p(2, "2\n", "theirs\n", "ours\n")]);
        // Two passages, with the line of each in theirs.
        let b = "a\nb\nc\nd\ne\nf\n";
        let o = "a\nB1\nc\nd\ne\nF1\n";
        let t = "x\ny\na\nB2\nc\nd\ne\nF2\n";
        assert_eq!(passages(b, o, t), vec![p(4, "b\n", "B2\n", "B1\n"), p(8, "f\n", "F2\n", "F1\n")]);
        // A deletion against an edit: the passage starts where the deleted lines were.
        assert_eq!(passages("1\n2\n3\n", "1\nTWO\n3\n", "1\n3\n"), vec![p(2, "2\n", "", "TWO\n")]);
    }

    #[test]
    fn insertions_at_one_point() {
        let b = "a\nb\n";
        assert_eq!(passages(b, "a\nours\nb\n", "a\ntheirs\nb\n"), vec![p(2, "", "theirs\n", "ours\n")]);
        // The same insertion on both sides is taken once.
        assert_eq!(merged(b, "a\nnew\nb\n", "a\nnew\nb\n"), "a\nnew\nb\n");
    }

    #[test]
    fn identical_changes_taken_once() {
        let b = "1\n2\n3\n4\n5\n";
        assert_eq!(merged(b, "1\nTWO\n3\n4\n5\n", "1\nTWO\n3\n4\nFIVE\n"), "1\nTWO\n3\n4\nFIVE\n");
        assert_eq!(merged(b, "1\n5\n", "1\n5\n"), "1\n5\n");
    }

    #[test]
    fn crlf() {
        let b = "a\r\nb\r\nc\r\nd\r\n";
        assert_eq!(merged(b, "A\r\nb\r\nc\r\nd\r\n", "a\r\nb\r\nc\r\nD\r\n"), "A\r\nb\r\nc\r\nD\r\n");
        // A line's ending is part of it: changing it is an edit.
        assert_eq!(passages(b, "a\r\nb\nc\r\nd\r\n", "a\r\nB\r\nc\r\nd\r\n"), vec![p(2, "b\r\n", "B\r\n", "b\n")]);
    }

    #[test]
    fn missing_final_newline() {
        let b = "1\n2\n3\n4";
        assert_eq!(merged(b, "ONE\n2\n3\n4", "1\n2\n3\nFOUR"), "ONE\n2\n3\nFOUR");
        assert_eq!(merged(b, "ONE\n2\n3\n4", "1\n2\n3\n4\n"), "ONE\n2\n3\n4\n");
        assert_eq!(passages(b, "1\n2\n3\n4\n", "1\n2\n3\nfour"), vec![p(4, "4", "four", "4\n")]);
    }

    /// The draft: theirs' changes that don't overlap, ours elsewhere, each passage as ours has it,
    /// and where each passage sits in it.
    #[test]
    fn draft() {
        let b = "a\nb\nc\nd\ne\nf\n";
        let o = "a\nB1\nB1b\nc\nd\ne\nF1\n";
        let t = "x\ny\na\nB2\nc\nd\nE\n";
        let Merge3::Conflicts { draft, passages } = merge3(b.as_bytes(), o.as_bytes(), t.as_bytes()).unwrap() else { panic!("merged") };
        // Their insertion at the top lands; b and f are ours. e→E touches f's deletion, so it
        // conflicts with ours (f→F1): one passage of e..f.
        assert_eq!(String::from_utf8(draft).unwrap(), "x\ny\na\nB1\nB1b\nc\nd\ne\nF1\n");
        let at: Vec<_> = passages.iter().map(|p| (p.line, p.draft_line, p.draft_lines)).collect();
        assert_eq!(at, vec![(4, 4, 2), (7, 8, 2)]);
        assert_eq!((passages[1].base.as_str(), passages[1].theirs.as_str(), passages[1].ours.as_str()), ("e\nf\n", "E\n", "e\nF1\n"));
    }

    #[test]
    fn over_the_limit() {
        assert!(merge3(&vec![b'a'; MAX_BYTES + 1], b"", b"").is_err());
        assert!(merge3(b"", b"", &vec![b'a'; MAX_BYTES]).is_ok());
    }

    /// The action, by blob ids: a merge, passages, an empty base, and its refusals.
    #[test]
    fn action_by_ids() {
        let r = crate::merge::tests::Repo::new("merge3");
        let blob = |name: &str, text: &str| {
            r.write(name, text);
            r.git(&["hash-object", "-w", name])
        };
        let base = blob("base", "1\n2\n3\n4\n5\n");
        let theirs = blob("theirs", "1\n2\n3\n4\nFIVE\n");
        let big = blob("big", &"x\n".repeat(MAX_BYTES / 2 + 1));
        let g = r.open();
        let b64 = |s: &str| crate::code::base64(s.as_bytes());
        let call = |o: Value| match action(&g, &o).unwrap() {
            Out::Json(code, v) => (code, v),
            _ => panic!("not JSON"),
        };
        let (code, v) = call(json!({"base": base, "theirs": theirs, "ours": b64("ONE\n2\n3\n4\n5\n")}));
        assert_eq!((code, v["merged"].as_str()), (200, Some(b64("ONE\n2\n3\n4\nFIVE\n").as_str())));
        let (code, v) = call(json!({"base": base, "theirs": theirs, "ours": b64("1\n2\n3\n4\nfive\n")}));
        assert_eq!((code, &v["passages"]), (200, &json!([{"line": 5, "draftLine": 5, "draftLines": 1, "base": "5\n", "theirs": "FIVE\n", "ours": "five\n"}])));
        assert_eq!(v["draft"].as_str(), Some(b64("1\n2\n3\n4\nfive\n").as_str()));
        // No base: both sides added the page. The same text merges; different text is one passage.
        let (code, v) = call(json!({"base": null, "theirs": theirs, "ours": b64("1\n2\n3\n4\nFIVE\n")}));
        assert_eq!((code, v["merged"].as_str()), (200, Some(b64("1\n2\n3\n4\nFIVE\n").as_str())));
        let (_, v) = call(json!({"theirs": theirs, "ours": b64("other\n")}));
        assert_eq!(v["passages"][0]["line"], 1);
        // Refusals: too large (from the header), not a blob here, bad params.
        assert_eq!(call(json!({"base": base, "theirs": big, "ours": b64("")})).0, 413);
        assert_eq!(call(json!({"base": base, "theirs": theirs, "ours": crate::code::base64(&vec![b'a'; MAX_BYTES + 1])})).0, 413);
        let commit = r.commit("f", "x\n", "c").to_string();
        assert_eq!(call(json!({"base": base, "theirs": commit, "ours": b64("")})).0, 404);
        assert_eq!(call(json!({"base": "0".repeat(40), "theirs": theirs, "ours": b64("")})).0, 404);
        assert_eq!(call(json!({"base": base, "theirs": theirs, "ours": "not base64!"})).0, 400);
        assert_eq!(call(json!({"base": base, "ours": b64("")})).0, 400);
        assert_eq!(call(json!({"base": 7, "theirs": theirs, "ours": b64("")})).0, 400);
        assert_eq!(call(json!({"base": base, "theirs": "not an id", "ours": b64("")})).0, 400);
    }

    /// Against `git merge-file` itself, on many small random three-way edits over a small
    /// alphabet of lines (so the sides collide often): the same verdict, the same merged text,
    /// and the same diff3 passages. Skipped where git isn't installed.
    #[test]
    fn agrees_with_git_merge_file() {
        use std::process::Command;
        if Command::new("git").arg("--version").output().is_err() {
            eprintln!("no git: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("merge3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut rnd = move |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        const LINES: [&str; 6] = ["a\n", "b\n", "c\n", "d\r\n", "e\n", "f\n"];
        let mut checked = (0, 0);
        for _ in 0..400 {
            let base: Vec<&str> = (0..rnd(10)).map(|_| LINES[rnd(6) as usize]).collect();
            let mut edit = |base: &[&str]| {
                let mut v: Vec<&str> = base.to_vec();
                for _ in 0..1 + rnd(3) {
                    let at = rnd(v.len() as u64 + 1) as usize;
                    match rnd(3) {
                        0 => v.insert(at, LINES[rnd(6) as usize]),
                        1 if at < v.len() => {
                            v.remove(at);
                        }
                        _ if at < v.len() => v[at] = LINES[rnd(6) as usize],
                        _ => {}
                    }
                }
                let mut s = v.concat();
                if rnd(5) == 0 && s.ends_with('\n') {
                    s.pop();
                }
                s
            };
            let ours = edit(&base);
            let theirs = edit(&base);
            let base = base.concat();
            for (n, s) in [("o", &ours), ("b", &base), ("t", &theirs)] {
                std::fs::write(dir.join(n), s).unwrap();
            }
            let git = Command::new("git").current_dir(&dir).args(["merge-file", "-p", "--diff3", "-L", "O", "-L", "B", "-L", "T", "o", "b", "t"]).output().unwrap();
            let mine = merge3(base.as_bytes(), ours.as_bytes(), theirs.as_bytes()).unwrap();
            let case = format!("base {base:?} ours {ours:?} theirs {theirs:?}\ngit {:?}", String::from_utf8_lossy(&git.stdout));
            match (git.status.code(), mine) {
                (Some(0), Merge3::Merged(m)) => {
                    assert_eq!(m, git.stdout, "{case}");
                    checked.0 += 1;
                }
                (Some(n), Merge3::Conflicts { passages: ps, draft }) if n > 0 => {
                    assert_eq!(ps.len(), n as usize, "{case}\n{ps:?}");
                    // Each passage's lines in the draft are ours' text of it.
                    let lines: Vec<&[u8]> = draft.split_inclusive(|&b| b == b'\n').collect();
                    for p in &ps {
                        assert_eq!(lines[p.draft_line - 1..p.draft_line - 1 + p.draft_lines].concat(), p.ours.as_bytes(), "{case}\n{p:?}");
                    }
                    checked.1 += 1;
                }
                (code, mine) => panic!("git {code:?}, merge3 {mine:?}: {case}"),
            }
        }
        std::fs::remove_dir_all(&dir).ok();
        eprintln!("agreed with git on {} merges and {} conflicts", checked.0, checked.1);
    }
}
