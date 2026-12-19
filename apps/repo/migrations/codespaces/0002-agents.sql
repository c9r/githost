-- The codespaces aspect, version 2: which of a person's agents use their secret, and a held-back secret's
-- stand-in shape (MECHANISMS.md §9; product's access.md §5, "Which secrets it may use"; program
-- projects/keys/notebooks/secrets-held.md).
--
-- `agents` is a person's own secret's only (at a user's account): 'all' of the agents they answer for, or
-- 'selected', those in codespaces_selected_agents. An organization's and a repository's are always 'all': their
-- agents follow the repository roles. Every secret kept before this version reads 'all', so no running agent
-- loses one on deploy; a new person's secret starts 'selected' with none, but for the model login (lib's
-- secret-names.ts MODEL_LOGIN_NAMES), which starts 'all'.
ALTER TABLE codespaces_secrets ADD COLUMN agents TEXT NOT NULL DEFAULT 'all'
  CHECK (agents IN ('all', 'selected'));

-- What a held-back secret's stand-in looks like (lib's known-keys.ts KeyShape, as JSON: its kind's public prefix,
-- its length, its alphabet), read from the value as it's set, so a start makes one without the value. Null: no
-- place, or kept before this version (the stand-in then says nothing of the key, KeyShape's unknown shape).
ALTER TABLE codespaces_secrets ADD COLUMN shape TEXT;

CREATE TABLE codespaces_selected_agents (
  -- Removed with its secret, in the same transaction (codespaces-sql.ts deleteSecret).
  name TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  PRIMARY KEY (name, agent_id)
) WITHOUT ROWID;

-- "Which of this person's secrets does this agent use" (forAgent, a start): one range, by agent.
CREATE INDEX codespaces_selected_agents_agent ON codespaces_selected_agents (agent_id);
