-- Decision files in the issue index (src/repo/record.ts, docs/API.md "Decisions"): any *.md under
-- <project>/<decisions>/ (`decisions:` in .githost/config). Derived, like the rest of the index.
--
-- `kind` is 'issue' or 'decision' (the board reads issues only). A decision also keeps its blob id
-- (`blob_oid`; `oid` is SQLite's rowid alias; the page's base for POST /files) and its body after the front matter (≤ 16 KiB; a body
-- cut there ends with U+0000, which the read strips and reports as body_truncated), and who
-- decided: the commit that set `decided:` (`decided_sha`, `decided_at` in ms, `decided_author` as
-- JSON {login, name, email, kind, owner}), found by the engine. `known` is 0 when the engine's
-- walks didn't reach that commit. Who pushed it is read from commit_pushes at read time.
-- Both tables gain the same columns in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue';
ALTER TABLE record_issues ADD COLUMN blob_oid TEXT;
ALTER TABLE record_issues ADD COLUMN body TEXT;
ALTER TABLE record_issues ADD COLUMN decided_sha TEXT;
ALTER TABLE record_issues ADD COLUMN decided_at INTEGER;
ALTER TABLE record_issues ADD COLUMN decided_author TEXT;
ALTER TABLE record_issues ADD COLUMN known INTEGER NOT NULL DEFAULT 1;
CREATE INDEX record_issues_kind ON record_issues (kind, project);
ALTER TABLE record_issues_next ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue';
ALTER TABLE record_issues_next ADD COLUMN blob_oid TEXT;
ALTER TABLE record_issues_next ADD COLUMN body TEXT;
ALTER TABLE record_issues_next ADD COLUMN decided_sha TEXT;
ALTER TABLE record_issues_next ADD COLUMN decided_at INTEGER;
ALTER TABLE record_issues_next ADD COLUMN decided_author TEXT;
ALTER TABLE record_issues_next ADD COLUMN known INTEGER NOT NULL DEFAULT 1;
