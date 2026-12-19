//! One file's line diff, the one way every diff the engine answers is made: a page's files, the
//! `.diff` text and a review comment's hunk. Histogram with git's indent heuristic, as `git diff`.
//!
//! With whitespace hidden (GitHub's `?w=1`, `git diff -w`), lines are compared with all their
//! whitespace taken out, so a re-indented block is no longer a change and the one line that really
//! changed stands alone. What's shown is still the file's real lines, never the compared form:
//! removed lines as they were, added lines as they are, and unchanged lines as they are now, so a
//! line's number on either side is its real number and a comment made on it lands on the same line
//! in the ordinary diff.

use gix::diff::blob::{
    Algorithm, Diff, IndentHeuristic, IndentLevel, InternedInput, diff_with_slider_heuristics,
};

/// How lines are compared. Part of the key of anything that keeps a diff: a diff with whitespace
/// hidden must never be served where the ordinary one was asked for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) enum Whitespace {
    /// Every change, whitespace included: the default, and what GitHub's API and `.diff` answer.
    #[default]
    Shown,
    /// Lines that differ only in whitespace are the same line.
    Hidden,
}

impl Whitespace {
    /// From a request's `ignoreWhitespace` (absent or false: shown).
    pub(crate) fn of(o: &serde_json::Value) -> Whitespace {
        if o.get("ignoreWhitespace")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        {
            Whitespace::Hidden
        } else {
            Whitespace::Shown
        }
    }
}

/// A file's diff: which lines changed, and the real lines to show them with.
pub(crate) struct LineDiff<'a> {
    /// The real lines. With whitespace hidden, an unchanged line's `before` token is its `after`
    /// line, so it's shown as it is now.
    input: InternedInput<&'a [u8]>,
    diff: Diff,
}

impl<'a> LineDiff<'a> {
    pub(crate) fn new(old: &'a [u8], new: &'a [u8], ws: Whitespace) -> Self {
        let mut input = InternedInput::new(old, new);
        let diff = match ws {
            Whitespace::Shown => diff_with_slider_heuristics(Algorithm::Histogram, &input),
            Whitespace::Hidden => {
                let diff = hidden(&input);
                shown_as_now(&mut input, &diff);
                diff
            }
        };
        LineDiff { input, diff }
    }

    pub(crate) fn additions(&self) -> u32 {
        self.diff.count_additions()
    }

    pub(crate) fn deletions(&self) -> u32 {
        self.diff.count_removals()
    }

    /// The hunks as git writes them, three lines of context; empty when nothing changed (with
    /// whitespace hidden, a file whose only change is whitespace).
    pub(crate) fn hunks(&self) -> std::io::Result<String> {
        crate::rawdiff::hunks(&self.diff, &self.input)
    }
}

/// The diff of `input`'s lines with all whitespace taken out of each, slid by the real lines'
/// indentation as `git diff` slides them.
fn hidden(input: &InternedInput<&[u8]>) -> Diff {
    let squeeze = |t: &gix::diff::blob::Token| -> Vec<u8> {
        input.interner[*t]
            .iter()
            .copied()
            .filter(|b| !b.is_ascii_whitespace())
            .collect()
    };
    let mut bare: InternedInput<Vec<u8>> = InternedInput::default();
    bare.update_before(input.before.iter().map(squeeze));
    bare.update_after(input.after.iter().map(squeeze));
    // A compared line's indentation is that of the first real line it stands for.
    let mut indent = vec![None; bare.interner.num_tokens() as usize];
    for (b, r) in bare
        .before
        .iter()
        .zip(&input.before)
        .chain(bare.after.iter().zip(&input.after))
    {
        indent[u32::from(*b) as usize].get_or_insert_with(|| {
            IndentLevel::for_ascii_line(input.interner[*r].iter().copied(), 8)
        });
    }
    let mut diff = Diff::compute(Algorithm::Histogram, &bare);
    diff.postprocess_with_heuristic(
        &bare,
        IndentHeuristic::new(|t| {
            indent[u32::from(t) as usize].unwrap_or_else(|| IndentLevel::for_ascii_line([], 8))
        }),
    );
    diff
}

/// Unchanged lines are printed from `before`; with whitespace hidden, make each one the line it
/// matched in `after`, so context reads as the file does now. The two sides' unchanged runs are
/// the same length, line for line.
fn shown_as_now(input: &mut InternedInput<&[u8]>, diff: &Diff) {
    let (mut b, mut a) = (0usize, 0usize);
    let ends = diff.hunks().map(|h| {
        (
            h.before.start as usize,
            (h.before.end as usize, h.after.end as usize),
        )
    });
    for (to, next) in ends.chain([(input.before.len(), (0, 0))]) {
        while b < to {
            input.before[b] = input.after[a];
            (b, a) = (b + 1, a + 1);
        }
        (b, a) = next;
    }
}

#[cfg(test)]
mod tests {
    use super::{LineDiff, Whitespace};

    /// A block of 40 lines indented by one level, with one of them really changed.
    fn reindented() -> (String, String) {
        let old: String = (0..40).map(|i| format!("let v{i} = {i};\n")).collect();
        let new: String = (0..40)
            .map(|i| {
                if i == 20 {
                    "    let v20 = 21;\n".to_owned()
                } else {
                    format!("    let v{i} = {i};\n")
                }
            })
            .collect();
        (
            format!("fn f() {{\n{old}}}\n"),
            format!("fn f() {{\n{new}}}\n"),
        )
    }

    #[test]
    fn hidden_whitespace_leaves_the_one_real_change_shown_as_it_is_now() {
        let (old, new) = reindented();
        let shown = LineDiff::new(old.as_bytes(), new.as_bytes(), Whitespace::Shown);
        assert_eq!((shown.additions(), shown.deletions()), (40, 40));
        let hidden = LineDiff::new(old.as_bytes(), new.as_bytes(), Whitespace::Hidden);
        assert_eq!((hidden.additions(), hidden.deletions()), (1, 1));
        // Context is the file as it is now; line numbers are the real ones on both sides.
        assert_eq!(
            hidden.hunks().unwrap(),
            "@@ -19,7 +19,7 @@\n     let v17 = 17;\n     let v18 = 18;\n     let v19 = 19;\n-let v20 = 20;\n+    let v20 = 21;\n     let v21 = 21;\n     let v22 = 22;\n     let v23 = 23;\n"
        );
    }

    #[test]
    fn a_file_whose_only_change_is_whitespace_has_no_hunks_hidden() {
        let hidden = LineDiff::new(b"a\n  b\nc\n", b"a\n\tb \nc\n", Whitespace::Hidden);
        assert_eq!(
            (
                hidden.additions(),
                hidden.deletions(),
                hidden.hunks().unwrap()
            ),
            (0, 0, String::new())
        );
        let shown = LineDiff::new(b"a\n  b\nc\n", b"a\n\tb \nc\n", Whitespace::Shown);
        assert_eq!(shown.hunks().unwrap(), "@@ -1,3 +1,3 @@\n a\n-  b\n+\tb \n c\n");
    }

    #[test]
    fn hidden_whitespace_still_shows_lines_added_and_removed() {
        let hidden = LineDiff::new(b"a\nb\nc\n", b"a\n  b\nnew\nc\n", Whitespace::Hidden);
        assert_eq!(
            hidden.hunks().unwrap(),
            "@@ -1,3 +1,4 @@\n a\n   b\n+new\n c\n"
        );
        // A blank line added is still a line added, as in `git diff -w`.
        let blank = LineDiff::new(b"a\nb\n", b"a\n\nb\n", Whitespace::Hidden);
        assert_eq!((blank.additions(), blank.deletions()), (1, 0));
    }
}
