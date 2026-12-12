-- The record summary (src/repo/record.ts, docs/API.md "Record"). Derived state: none of it is
-- exported (repo/export.ts NOT_EXPORTED); the next compute after a restore builds it again.

-- The summary the engine last computed (one row), and the branch tips it was built from: the next
-- compute scans for_you lines only in what changed since. `gen` is the ref generation it saw
-- (meta record_gen): a ref update during a compute leaves the summary due again. `githost` 0: the
-- default branch has no .githost/, so no record (body '{}'). `config` is .githost/config parsed
-- (crates/engine/src/config.rs), keyed by the .githost/ tree it was read from (`config_tree`), for
-- the hooks to reuse.
CREATE TABLE record_summary (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  githost INTEGER NOT NULL,
  config_tree TEXT,
  config TEXT,
  body TEXT NOT NULL,
  tips TEXT NOT NULL,
  gen INTEGER NOT NULL,
  computed_at INTEGER NOT NULL
);

-- Lines added to *.md files that name a login or say an owner phrase, newest last; the newest
-- FOR_YOU_KEEP are kept, and a line a later commit on its branch removes goes (by branch, path, text). `logins` is " a b " (lower case, space-delimited), matched with instr;
-- `phrase` is set for the owner phrases. A line is kept once per (commit, path, line).
CREATE TABLE record_for_you (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sha TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  branch TEXT NOT NULL,
  text TEXT NOT NULL,
  logins TEXT NOT NULL,
  phrase TEXT,
  body TEXT NOT NULL,
  UNIQUE (sha, path, line)
);
CREATE INDEX record_for_you_line ON record_for_you (path, branch);
