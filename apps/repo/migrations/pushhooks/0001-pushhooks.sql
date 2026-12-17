-- Push hooks (src/pushhooks/): the repository's .githost/register.ts as registered from its default
-- branch, every run of its hooks, and registrations per day. Main's migrations/pushhooks 0001-0002,
-- with the registering agent's login kept as main kept it. Named apart from webhooks.

-- The registration: at most one row (id 1), replaced in the transaction of the default-branch
-- update that changed .githost/ (and gone with .githost/). `tree`: the .githost tree it was made
-- from; `bundle`: register.ts's blob (null: built-ins only); `code`: its stripped JavaScript;
-- `hooks`: the registered hooks' matchers (JSON); `builtins`: config's switches (JSON).
CREATE TABLE push_hook_registration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tree TEXT NOT NULL,
  bundle TEXT,
  code TEXT,
  hooks TEXT NOT NULL,
  builtins TEXT NOT NULL,
  agent TEXT NOT NULL,
  -- The act that landed this register.ts (acts), which every one of its hooks acts for.
  act INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- Every hook run githost witnessed, written by githost (never the hook), in the transaction that
-- applied or refused the update. `outcome`: pass, refuse, threw, cut, timeout, skipped,
-- not-reached. `bundle`: the register.ts blob that ran (null for a built-in). The newest
-- RUNS_MAX are kept (pushhooks.ts).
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

-- New register.ts registered per UTC day (REGISTERING_PER_DAY). `day`: days since the epoch, UTC.
-- A week is kept.
CREATE TABLE push_hook_registering (
  day INTEGER PRIMARY KEY,
  count INTEGER NOT NULL
);
