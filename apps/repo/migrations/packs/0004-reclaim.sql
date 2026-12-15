-- Reclaim (design/repo-packs.md, "Reclaim"): the last scan's result per pack, and the roots the
-- running rewrite walked from.
--
-- pack_live: a pack as the scan found it. `live`, its bytes reachable that no older pack holds;
-- `unreachable`, those nothing reaches; `duplicates`, how many of its entries an older pack holds
-- (exact). What's neither live nor unreachable is duplicated. reclaimPick reads it.
CREATE TABLE pack_live (
  key TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  live INTEGER NOT NULL,
  unreachable INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- The roots the running rewrite job was given (at most one job runs). Its swap goes ahead only when
-- every root now is among them: a root that moved since (a push, a new pull head) may reach objects
-- the rewrite didn't keep. Rows, not a hash: the swap compares sets in one transaction, no await.
CREATE TABLE pack_job_roots (
  oid TEXT PRIMARY KEY
);
