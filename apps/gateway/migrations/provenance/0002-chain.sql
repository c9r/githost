-- Repo aspect "provenance" v2 (V2, program agents-tree.md "The chain in provenance"): the pushing
-- agent's chain, [{id, login, type}] from its creator up to a person, JSON, from the caller's own
-- account at push time (0 calls), beside owner/owner_id (on_behalf_of). NULL: a person, a root
-- agent, or a row from before.
ALTER TABLE ref_log ADD COLUMN chain TEXT;
ALTER TABLE commit_pushes ADD COLUMN chain TEXT;
