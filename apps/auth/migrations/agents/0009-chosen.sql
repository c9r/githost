-- A person's choice of an agent's grant (#105): when a person sets an agent's grant, it holds as a
-- ceiling every other writer stays within, the agent itself, its makers and its peers with
-- agents: write included, and so does what the agent makes or widens. JSON {by, at, grant}, or
-- NULL: no person has chosen one, or the last chose none (unrestricted). Only a person replaces it.
ALTER TABLE AgentGrant ADD COLUMN chosen TEXT;
