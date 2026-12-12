-- Repo aspect "collab" v2: an issue's (and pull request's) author by account id, and a Bot
-- author's owner login, kept at write from the actor as comments keep theirs (issues/store.ts
-- insertIssue), so issue, pull and search shapes show `agent_owner` at 0 calls. NULL on older
-- rows: shown without, as older comments are.
ALTER TABLE issues ADD COLUMN author_id INTEGER;
ALTER TABLE issues ADD COLUMN author_owner TEXT;
