-- Repo aspect "core" v6: the frozen-pack rewrite (ARCHITECTURE.md "Frozen-pack rewrite"). What the
-- last reachability scan found per live pack: its bytes, those reachable that no older pack holds
-- (live), those nothing reaches (unreachable), and how many of its entries an older pack holds
-- (duplicates). A row goes with its pack; a pack pushed since
-- has none until the next scan.
CREATE TABLE IF NOT EXISTS pack_live (
  key TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  live INTEGER NOT NULL,
  unreachable INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  at INTEGER NOT NULL
);
