-- The record summary (src/repo/record.ts, docs/API.md "Record"). Derived state: none of it is
-- exported (repo/export.ts NOT_EXPORTED); the next compute after a restore builds it again.

-- The summary the engine last computed (one row), and the branch tips it was built from. `gen` is the ref generation it saw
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
