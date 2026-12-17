-- An import's walk of its file's later commits (issues-import.ts `step`): the last commit walked into
-- the body, whether the walk is done, and the blocks of text others appended that became their
-- comments, which later bodies leave out (a JSON array of strings).
ALTER TABLE issue_imports ADD COLUMN walked TEXT;
ALTER TABLE issue_imports ADD COLUMN done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issue_imports ADD COLUMN peeled TEXT NOT NULL DEFAULT '[]';

-- Credits grow two more ways (resolver steps 2–3): `mapped`, by the repository owner's identity
-- mapping committed at `mapped_in` by a person who owns the organization, and `placeholder`, the
-- organization's imported identity of the commit's name. SQLite can't widen a CHECK, so the table is
-- made again with its rows.
CREATE TABLE issue_import_credits_next (
  -- issue/<n>, comment/<id>, event/<id> or body/<sha>.
  part TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  sha TEXT,
  source TEXT NOT NULL,
  credit TEXT NOT NULL CHECK (credit IN ('push', 'mapped', 'placeholder', 'ghost')),
  mapped_in TEXT
);
INSERT INTO issue_import_credits_next (part, number, sha, source, credit)
  SELECT part, number, sha, source, credit FROM issue_import_credits;
DROP TABLE issue_import_credits;
ALTER TABLE issue_import_credits_next RENAME TO issue_import_credits;
CREATE INDEX issue_import_credits_number ON issue_import_credits (number);
