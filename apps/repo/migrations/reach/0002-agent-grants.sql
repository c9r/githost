-- An agent's grant, whole, as auth delivers it on the Account stream (account/grant;
-- system-design.md, claims): its version, and its limits as JSON, or NULL for an unrestricted agent.
-- It replaces grant_versions. A version alone would read as unrestricted, and auth delivers every
-- agent's grant at its construction, so an agent with no row here is refused (fail closed). Nothing
-- in grant_versions is carried over: a version without its grant is exactly what mustn't be read.
CREATE TABLE agent_grants (
  account_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL,
  limits TEXT
);
DROP TABLE grant_versions;
