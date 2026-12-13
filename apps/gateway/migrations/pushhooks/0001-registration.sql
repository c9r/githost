-- Push hooks (src/pushhooks/, program project/hooks): a repository's .githost/register.ts, as
-- registered from its default branch, and every run of its hooks. Named apart from webhooks'
-- `hooks` and `hook_deliveries`.

-- The registration: at most one row (id 1), replaced in the transaction of the default-branch
-- update that changed .githost/ (and gone with .githost/). `tree` is the .githost tree it was made
-- from; `bundle` the register.ts blob (null: no register.ts, built-ins only); `code` its stripped
-- JavaScript; `hooks` the registered hooks' matchers (JSON); `builtins` config's switches (JSON).
CREATE TABLE push_hook_registration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tree TEXT NOT NULL,
  bundle TEXT,
  code TEXT,
  hooks TEXT NOT NULL,
  builtins TEXT NOT NULL,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL
);

-- Every hook run githost witnessed, written by githost (never the hook): with the push's CAS when
-- it went ahead, else on its own when the hooks refused it. `outcome`: pass, refuse, threw, cut,
-- timeout, skipped. `bundle`: the register.ts blob that ran (null for a built-in). Kept newest
-- PUSH_HOOK_RUNS_MAX (store.ts).
CREATE TABLE push_hook_runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  ref TEXT NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  hook TEXT NOT NULL,
  event TEXT NOT NULL,
  outcome TEXT NOT NULL,
  message TEXT,
  ms INTEGER NOT NULL,
  bundle TEXT,
  at INTEGER NOT NULL
);
