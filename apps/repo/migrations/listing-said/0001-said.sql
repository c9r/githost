-- The agents by when each last spoke (GET /agents/listing?sort=status), and the same of those one
-- agent made (&creator=): what a person reads to see what their agents say they're doing.
--
-- said_at: its newest status's time, or when it was made while it has none (0: not known here). It
-- moves with the status alone, and changed_at no longer does, so a status writes the row and these two.
ALTER TABLE agent_listing ADD COLUMN said_at INTEGER NOT NULL DEFAULT 0;
UPDATE agent_listing SET said_at = coalesce(status_at, created_at, 0);
CREATE INDEX agent_listing_said ON agent_listing (said_at, account_id) WHERE revoked_at IS NULL;
-- Only agents an agent made are in this one (agents' ids start at 2^30): a person's
-- are the whole list.
CREATE INDEX agent_listing_said_made ON agent_listing (creator_id, said_at, account_id)
  WHERE creator_id >= 1073741824 AND revoked_at IS NULL;

-- `created` counts the live ones, so it's the total of that list. Until now it counted the revoked too.
UPDATE agent_listing SET created = max(created - gone.n, 0)
  FROM (SELECT creator_id AS id, count(*) AS n FROM agent_listing
    WHERE revoked_at IS NOT NULL AND creator_id IS NOT NULL GROUP BY creator_id) AS gone
  WHERE gone.id = agent_listing.account_id;
