-- Who removed a runner (docs/api/runners.md): 'owner' when its person or an org owner removed it
-- (DELETE /runners/:id), 'self' when the computer removed itself on its own credential (githostd's
-- `leave`, POST /runner/leave). NULL while it isn't removed. Every runner removed before this was
-- removed by its owner, the only way there was.
ALTER TABLE Runner ADD COLUMN revokedBy TEXT CHECK (revokedBy IN ('owner', 'self'));
UPDATE Runner SET revokedBy = 'owner' WHERE revokedAt IS NOT NULL;
-- What GET /runners lists of the removed: the owner's, removed in the last 30 days.
CREATE INDEX RunnerRemoved ON Runner (accountId, revokedAt) WHERE revokedAt IS NOT NULL;
