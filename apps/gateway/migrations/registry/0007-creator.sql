-- Registry v7 (V2, program agents-tree.md): an agent's creator, the authority edge (`owner` stays
-- the namespace and billing root), mirrored to DB_ACCOUNTS so a creator's children are one query
-- (V2-2's cascades, a creator's list) and the chain one recursive query (the Access page's
-- limited_by). An agent a person made before V2 was made by its owner: it gets that person, as
-- its own Account DO's alarm does (account v6). An org's agent from before V2 stays a root (no
-- creator to name), as do the acceptance org's.
ALTER TABLE accounts ADD COLUMN creator_id INTEGER;
UPDATE accounts SET creator_id = (SELECT o.id FROM accounts o WHERE o.login_lc = lower(accounts.owner) AND o.type = 'User')
  WHERE type = 'Bot' AND owner IS NOT NULL AND creator_id IS NULL;
-- Every account again for D1, which gains the column (accounts 0006): the triggers saw the UPDATE
-- only for the rows it changed, and D1 needs every row's new column (NULL is a value there too).
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'accounts', json_array(id) FROM accounts;
