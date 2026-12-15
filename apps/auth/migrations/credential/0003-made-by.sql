-- Who made a personal token (rev-authority A2b): the person or agent whose call minted it (a new
-- agent's first token: its creator; a restore's: who restored it). A member who leaves an
-- organization loses the tokens they made for its agents, found by this. Null for a session, for
-- a token from before, and for one made with no principal (the administrator's).
ALTER TABLE Token ADD COLUMN madeBy INTEGER;
CREATE INDEX TokenMadeBy ON Token (accountId, madeBy) WHERE madeBy IS NOT NULL;
