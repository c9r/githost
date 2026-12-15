-- A join's key (program design/directory.md, "Join keys"): the random key a sign-in join claims a
-- person's login with, so the same identity's next join can take an unconstructed claim over
-- exactly, and auth's sweep can free one its owner never came back for. Taking a claim over clears
-- the key, so the sweep can no longer free it. Unique where set: one key, one claim.
ALTER TABLE accounts ADD COLUMN join_key TEXT;
CREATE UNIQUE INDEX accounts_join_key ON accounts (join_key) WHERE join_key IS NOT NULL;
