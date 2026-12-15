-- The usage aspect's tables (one object is one Tenant, the payer). Only the usage aspect writes them.

-- The payer's plan limits, one row, from Account's stream (`account/plan`). No row: unlimited.
CREATE TABLE limits (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  unlimited INTEGER NOT NULL CHECK (unlimited IN (0, 1)),
  plan TEXT NOT NULL,
  grace REAL NOT NULL,
  storage_bytes INTEGER NOT NULL,
  repo_count INTEGER NOT NULL,
  ci_seconds INTEGER NOT NULL
);

-- The payer's settled totals, one row: stored bytes and repositories counted.
CREATE TABLE usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  repo_count INTEGER NOT NULL DEFAULT 0
);

-- Time per monthly period ("2026-12", UTC): CI seconds (limited) and engine seconds (recorded only).
CREATE TABLE usage_periods (
  period TEXT PRIMARY KEY,
  ci_seconds INTEGER NOT NULL DEFAULT 0,
  engine_seconds INTEGER NOT NULL DEFAULT 0
);

-- Each repository's stored bytes, so the Tenant knows its largest (names are the directory's).
CREATE TABLE usage_repos (
  repo_id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL
);
CREATE INDEX usage_repos_bytes ON usage_repos (bytes);

-- Room held for a push or an upload (and a repository's slot, for a create or a transfer in) until
-- it's settled, or until it expires.
CREATE TABLE reservations (
  reservation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  repo INTEGER NOT NULL CHECK (repo IN (0, 1)),
  use_kind TEXT NOT NULL CHECK (use_kind IN ('push', 'release-asset', 'artifact', 'cache-entry')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX reservations_expires ON reservations (expires_at);

-- Settles and engine records already applied, by id, so a repeat is a no-op. Pruned after the keep.
CREATE TABLE usage_applied (
  kind TEXT NOT NULL CHECK (kind IN ('settle', 'engine')),
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX usage_applied_at ON usage_applied (at);

-- CI charges applied, once each by key, in the period they were incurred. Pruned after the keep.
CREATE TABLE ci_charges (
  charge_key TEXT PRIMARY KEY,
  period TEXT NOT NULL,
  seconds INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX ci_charges_at ON ci_charges (at);

-- The CI notices sent, once a period each level.
CREATE TABLE ci_notices (
  period TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level IN (80, 100)),
  at INTEGER NOT NULL,
  PRIMARY KEY (period, level)
);
