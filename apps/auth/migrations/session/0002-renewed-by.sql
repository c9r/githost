-- The session that renewed this one (its `renews`), found by an index rather than a scan of the
-- agent's sessions: GET /session/:id's renewedBy.
CREATE INDEX SessionRenews ON Session (accountId, renews) WHERE renews IS NOT NULL;
