-- An issue, a comment or a question githost wrote as a commit changes no code, so it stands for the
-- commit under it: checks and approvals there hold here. `stands_for` is that commit, already followed
-- through any such commits between, so a reader takes one row and never walks history. Set only by an
-- issue route as it makes the commit, once every path it writes is an issue's or a question's Markdown.
-- `stands_since`: how many such commits are between, this one included.
ALTER TABLE commit_pushes ADD COLUMN stands_for TEXT;
ALTER TABLE commit_pushes ADD COLUMN stands_since INTEGER;
