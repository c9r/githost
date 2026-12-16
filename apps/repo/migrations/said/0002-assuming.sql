-- An agent's statuses here that were assuming something: its last on an issue is one seek, for when
-- its newest there no longer says (as the Tenant's status_assuming).
CREATE INDEX said_assuming ON said (agent_id, issue_number, issue_path, seq) WHERE assuming <> '[]';
