-- Account aspect "account" v6 (V2, program agents-tree.md): an agent's creator (the authority edge;
-- `owner` stays the namespace and billing root), its grant (what it may do at most: the
-- fine-grained token's shape, repositories by id; JSON) and its chain (creator first, ending at a
-- person, at most 8; JSON [{id, login, type}]), fixed at creation. NULL: a root (a person, an
-- agent an administrator made, an org's agent from before V2).
ALTER TABLE account ADD COLUMN creator_id INTEGER;
ALTER TABLE account ADD COLUMN creator_login TEXT;
ALTER TABLE account ADD COLUMN grant_json TEXT;
ALTER TABLE account ADD COLUMN chain TEXT;
-- Narrowing is never silent: where an agent's chain caps a role it held, a row here (the walk an
-- agent from before V2 makes once, a page per alarm: narrow_after its cursor, narrow_state
-- 'walking' then 'done'), listed on its page and in one notice to its person.
ALTER TABLE account ADD COLUMN narrow_after TEXT;
ALTER TABLE account ADD COLUMN narrow_state TEXT;
CREATE TABLE narrowed (
  repo TEXT PRIMARY KEY,
  was TEXT NOT NULL,
  now TEXT,
  by_login TEXT NOT NULL,
  at INTEGER NOT NULL
);
-- An owner's list of its agents names each one's creator (a person, or another agent of the same
-- owner): the agents API's `creator`, at no extra call. NULL on rows from before: their creator is
-- the owner (a person's) or unknown (an org's).
ALTER TABLE agents ADD COLUMN creator_login TEXT;
