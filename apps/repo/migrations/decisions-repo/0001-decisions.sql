-- Repo aspect "decisions" v1 (the Repo Domain's; migrations/decisions is the Inbox's list of
-- decisions asked of a principal): questions put to an account about a subject, handed on at most three
-- times (src/decisions/decisions.ts). Principals are account ids; *_owner_id is an agent's owner,
-- kept for those who acted here (asked, decided, the change's author).
CREATE TABLE decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'merge', 'run_approval', 'ask')),
  subject INTEGER NOT NULL,
  ref TEXT,
  title TEXT NOT NULL DEFAULT '',
  question TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'approved', 'feedback', 'taken_back')),
  asked_by_id INTEGER NOT NULL,
  asked_by_owner_id INTEGER,
  asked_of_id INTEGER NOT NULL,
  holder_id INTEGER NOT NULL,
  author_id INTEGER,
  author_owner_id INTEGER,
  decided_by_id INTEGER,
  decided_by_owner_id INTEGER,
  decided_at INTEGER,
  note TEXT,
  counts INTEGER,
  head TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX decisions_holder ON decisions (state, holder_id, updated_at);
CREATE INDEX decisions_subject ON decisions (kind, subject, state);
CREATE INDEX decisions_updated ON decisions (updated_at, id);

CREATE TABLE decision_hops (
  decision INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  note TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (decision, seq)
) WITHOUT ROWID;

-- Prior versions of a decision (plat-record's Versions: lib/versions.ts): its row and hops before a
-- take back, a reopen, a hand-off or a restore.
CREATE TABLE decisions_versions (
  thing_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  prior TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  actor INTEGER,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  kept_until INTEGER NOT NULL,
  PRIMARY KEY (thing_id, version)
) WITHOUT ROWID;
CREATE INDEX decisions_versions_kept ON decisions_versions (kept_until);

-- The retention sweep's mark (queue.ts's convention, as pulls_sweep): set when a kept version arms
-- decisions/sweep, cleared or moved on by the receiver.
CREATE TABLE decisions_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);
INSERT INTO decisions_sweep (one, due) VALUES (1, NULL);
