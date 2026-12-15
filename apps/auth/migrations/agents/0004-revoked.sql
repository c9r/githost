-- A revoked agent stays its owner's, listed and named, and a restore brings it back; a retired one
-- is gone and its name free again. So revokedAt marks revoked, and liveness is retiredAt's. Nothing
-- set revokedAt before this migration, so no row changes meaning.
ALTER TABLE OwnedAgent ADD COLUMN retiredAt INTEGER;
-- When the agent last told its owner its mark (the agent's clock): an older mark arriving late, as a
-- retried one can, changes nothing.
ALTER TABLE OwnedAgent ADD COLUMN markedAt INTEGER NOT NULL DEFAULT 0;
DROP INDEX OwnedAgentLiveName;
CREATE UNIQUE INDEX OwnedAgentLiveName ON OwnedAgent (nameLc) WHERE retiredAt IS NULL;
