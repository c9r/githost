-- Each agent's machine on its owner's listing row (program#394: a codespace, in GitHub's terms), as its
-- Account told it (account/machine): GET /user/codespaces and a repository's codespaces read these, and
-- no agent or container is asked. Written as it changes, a start's size and repository and each
-- transition githostd reports (MECHANISMS.md §8), never moving changed_at.
--
-- machine_size null: it has no machine (never ran in githost's container, or its last start was on a
-- computer), and no codespace lists it.
ALTER TABLE agent_listing ADD COLUMN machine_size TEXT;
-- Its state in GitHub's words, when that began (ms), and the idle timeout githostd runs it with, in
-- minutes (0: never shut for idleness); null: not said.
ALTER TABLE agent_listing ADD COLUMN machine_state TEXT;
ALTER TABLE agent_listing ADD COLUMN machine_since INTEGER;
ALTER TABLE agent_listing ADD COLUMN machine_idle_minutes INTEGER;
-- The repository its last start in a container was for, by id; null: a goal in words.
ALTER TABLE agent_listing ADD COLUMN machine_repo_id INTEGER;
-- Whose Claude login it runs on (Remote Control): only they may open it. Answered only as whether the
-- reader may. Null: nobody's.
ALTER TABLE agent_listing ADD COLUMN machine_login_of INTEGER;

-- The machines, by agent id, and a repository's: each page one range. An index moves only as an agent
-- gains or loses a machine or starts one for another repository, never on a transition.
CREATE INDEX agent_listing_machine ON agent_listing (account_id) WHERE machine_size IS NOT NULL;
CREATE INDEX agent_listing_machine_repo ON agent_listing (machine_repo_id, account_id)
  WHERE machine_size IS NOT NULL;
