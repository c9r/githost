-- What happens after someone answers a question (a decision file, record-ops.ts). The answer itself
-- is the file's: `decided:` and `because:`, a commit by whoever gave it. These tables hold what a
-- commit can't: who was told of it, about which piece of work, and what each said back.

-- A decision's answer as the record pass last read it. `version` goes up each time the answer or its
-- reason changes, or it's taken back (choice NULL), so what was told and said belongs to one answer.
CREATE TABLE answers (
  path TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  choice TEXT,
  words TEXT,
  by_id INTEGER,
  at INTEGER NOT NULL,
  -- Set when the file isn't an agent's question but a person's answer to something it was assuming:
  -- which belief, as "owner/agent#<status id>.<which of the status's beliefs, from 1>".
  belief TEXT
) WITHOUT ROWID;
CREATE INDEX answers_belief ON answers (belief) WHERE belief IS NOT NULL;

-- Who was told of an answer. by_id NULL: githost told them (whoever asked, and everyone who had been
-- told the answer it replaces); else the agent or person who passed it on, with why in their words.
CREATE TABLE answer_told (
  told_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  -- The pull request or issue it may reach; NULL for whoever asked, and for work that isn't one.
  number INTEGER,
  -- The repository `number` is in, as "owner/name", when it isn't this one: as whoever told them wrote it.
  repo TEXT,
  why TEXT,
  by_id INTEGER,
  -- 0: the account is revoked or retired, so the work is known and nobody was told.
  reached INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);
CREATE UNIQUE INDEX answer_told_once ON answer_told (path, version, account_id, ifnull(number, 0), ifnull(repo, ''));

-- What each said back, in their own words. `question`: what they asked whoever answered, kept apart
-- from the report so it isn't lost among the others' replies; NULL when they asked nothing.
CREATE TABLE answer_replies (
  reply_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  question TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX answer_replies_path ON answer_replies (path, version, reply_id);
