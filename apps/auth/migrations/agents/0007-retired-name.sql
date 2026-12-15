-- A retired agent's name is never taken again (main's rule): anything that named the old agent by
-- owner/name (mentions, review requests, record files, CODEOWNERS) would resolve to another
-- principal. This finds a retired holder by name.
CREATE INDEX OwnedAgentRetiredName ON OwnedAgent (nameLc) WHERE retiredAt IS NOT NULL;
