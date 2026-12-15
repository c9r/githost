-- Who revoked this account, by rank: 1 when a site administrator did (or a cascade from an account a
-- site administrator revoked), so only a site administrator restores it (main's revoked_by_admin).
ALTER TABLE TreeState ADD COLUMN revokedByAdmin INTEGER NOT NULL DEFAULT 0;
