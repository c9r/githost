-- Account aspect "account" v8 (V2-2, program agents-tree.md "V2-2 revocation, as decided"): the
-- agents this account created, so a revoke reaches them from this DO's own list (no directory read,
-- no lag). Written by the creator's DO when an agent is made, restored, or moves up (V2-3).
CREATE TABLE IF NOT EXISTS children (id INTEGER PRIMARY KEY, login TEXT NOT NULL);
-- Agents created before this list: filled once from the directory (D1, by creator_id), a page per
-- alarm. NULL: not yet ('' and on are its cursor, the last id seen); 'done' when complete. An
-- account made after v8 starts 'done'.
ALTER TABLE account ADD COLUMN children_filled TEXT;
-- A revoke's cascade through this account's children: JSON {by, started_at, after (the last child id
-- reached)}, worked a page per alarm; NULL when there's none.
ALTER TABLE account ADD COLUMN cascade TEXT;
