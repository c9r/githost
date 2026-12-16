-- A closed or merged pull request whose commits a removal let go of (packs/removal-ops.ts; program
-- design/remove-commit.md): when, or null. It keeps no commit reachable from then on (ROOTS), its
-- review comments' and pending comments' diff hunks are cleared, and its diff reads as removed.
ALTER TABLE pulls ADD COLUMN let_go_at INTEGER;
