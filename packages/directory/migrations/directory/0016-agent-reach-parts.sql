-- An agent's repository count as its parts (repo's views 0016): with "all of" its owner's
-- repositories (`whole`), the owner's count here (repo_counts) less the ones it's kept out of
-- (`shut`), read as the list is; else its collaborator rows (`repos`); and, either way, its rows at
-- other owners' Tenants (`received`). So a repository made moves no agent's row. What it's been
-- given, not what its person allows today.
ALTER TABLE agent_reach ADD COLUMN whole INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_reach ADD COLUMN shut INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_reach ADD COLUMN received INTEGER NOT NULL DEFAULT 0;
