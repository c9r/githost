-- Reach, version 12: the repositories that may be holding a role this Tenant answered (repo/can.ts
-- holds one for a minute), and the epoch they last asked at. When a role changes the epoch moves,
-- and each repository still at an older one is told to forget (reach-askers-ops.ts). A row past
-- `until` holds nothing by then, and goes the next time any is told.
CREATE TABLE role_askers (
  repo_id INTEGER PRIMARY KEY,
  epoch INTEGER NOT NULL,
  until INTEGER NOT NULL
);
