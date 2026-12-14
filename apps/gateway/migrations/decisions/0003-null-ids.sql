-- Repo aspect "decisions" v3: a principal not known by id yet is NULL, not 0 (program
-- projects/platform/issues/id-zero-means-none.md). Its login matches it, and the first time that
-- login acts its id is pinned. SQLite can't drop NOT NULL in place, so both tables are rebuilt,
-- each 0 becoming NULL. An export from before restores through this too.
CREATE TABLE decisions_v3 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  subject INTEGER NOT NULL,
  ref TEXT,
  title TEXT NOT NULL DEFAULT '',
  question TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  asked_by_id INTEGER, asked_by_login TEXT NOT NULL, asked_by_type TEXT NOT NULL DEFAULT 'User',
  asked_of_id INTEGER, asked_of_login TEXT NOT NULL, asked_of_type TEXT NOT NULL DEFAULT 'User',
  holder_id INTEGER, holder_login TEXT NOT NULL, holder_type TEXT NOT NULL DEFAULT 'User',
  author_login TEXT, author_id INTEGER, author_owner TEXT, author_kind TEXT,
  decided_by_id INTEGER, decided_by_login TEXT, decided_at INTEGER,
  note TEXT, counts INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  head TEXT, decided_by_type TEXT, decided_by_owner TEXT, decided_by_owner_id INTEGER
);
INSERT INTO decisions_v3 (id, kind, subject, ref, title, question, state,
  asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, asked_of_type,
  holder_id, holder_login, holder_type, author_login, author_id, author_owner, author_kind,
  decided_by_id, decided_by_login, decided_at, note, counts, created_at, updated_at,
  head, decided_by_type, decided_by_owner, decided_by_owner_id)
SELECT id, kind, subject, ref, title, question, state,
  NULLIF(asked_by_id, 0), asked_by_login, asked_by_type, NULLIF(asked_of_id, 0), asked_of_login, asked_of_type,
  NULLIF(holder_id, 0), holder_login, holder_type, author_login, NULLIF(author_id, 0), author_owner, author_kind,
  NULLIF(decided_by_id, 0), decided_by_login, decided_at, note, counts, created_at, updated_at,
  head, decided_by_type, decided_by_owner, NULLIF(decided_by_owner_id, 0)
FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v3 RENAME TO decisions;
CREATE INDEX decisions_holder ON decisions(state, holder_id, updated_at);
CREATE INDEX decisions_subject ON decisions(kind, subject, state);
CREATE TABLE decision_hops_v3 (
  decision INTEGER NOT NULL, seq INTEGER NOT NULL,
  from_id INTEGER, from_login TEXT NOT NULL, from_type TEXT NOT NULL DEFAULT 'User',
  to_id INTEGER, to_login TEXT NOT NULL, to_type TEXT NOT NULL DEFAULT 'User',
  note TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (decision, seq)
);
INSERT INTO decision_hops_v3 (decision, seq, from_id, from_login, from_type, to_id, to_login, to_type, note, at)
SELECT decision, seq, NULLIF(from_id, 0), from_login, from_type, NULLIF(to_id, 0), to_login, to_type, note, at
FROM decision_hops;
DROP TABLE decision_hops;
ALTER TABLE decision_hops_v3 RENAME TO decision_hops;
UPDATE verdicts SET by_id = NULL WHERE by_id = 0;
UPDATE verdicts SET by_owner_id = NULL WHERE by_owner_id = 0;
