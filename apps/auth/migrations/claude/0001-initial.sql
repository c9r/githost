-- The claude aspect of the Account Domain (src/claude/), at a person's or an organization's object:
-- the Claude API key its agents' containers run on.
--
-- ClaudeKey: at most one. `box` is the key sealed to the engine Worker (lib's sealed-box.ts), bound to
-- this account; nothing in auth opens it. Removing the key deletes the row.
CREATE TABLE ClaudeKey (
  accountId INTEGER NOT NULL PRIMARY KEY,
  box TEXT NOT NULL,
  -- The person who gave it.
  addedBy INTEGER NOT NULL,
  addedAt INTEGER NOT NULL
) STRICT;
