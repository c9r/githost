-- Repo aspect "decisions" v2 (V2, agents-tree.md "the author rule by chain"): a verdict's
-- reviewer chain ids (JSON [id, …], creator first), so the gate applies the author rule by
-- chain when it counts the verdict later. NULL: a person, a root agent, or a row from before.
ALTER TABLE verdicts ADD COLUMN by_chain TEXT;
