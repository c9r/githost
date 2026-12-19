-- The default-checks aspect: whether the default branch passes its checks, kept as they change so
-- Home never works it out. Derived state: nothing here is versioned or exported.

-- One row, once the default branch has a tip. `tips`: the commits it has pointed at, newest first,
-- back to the one that decided (at most MAX_TIPS), each by the code commit its checks are under.
-- `newer`: how the newest one's checks stand while it hasn't decided. `failed`: the commits that
-- failed since the branch turned, the one that turned it first. `sent`: the value the Tenant has.
CREATE TABLE default_checks (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  branch TEXT NOT NULL,
  tips TEXT NOT NULL,
  decided TEXT,
  newer TEXT CHECK (newer IN ('checking', 'unchecked')),
  state TEXT NOT NULL CHECK (state IN ('passing', 'failing', 'none')),
  since INTEGER,
  commit_oid TEXT,
  check_name TEXT,
  check_url TEXT,
  check_run INTEGER,
  failed TEXT NOT NULL,
  sent TEXT
);

-- The issues and pull requests that named a commit or a run in `failed`, while the branch fails.
CREATE TABLE default_checks_links (
  number INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE INDEX default_checks_links_at ON default_checks_links (at, number);
