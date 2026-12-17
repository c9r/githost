-- What a repository's making gave the agents above its maker goes (product-head: a chain answers for
-- an agent, it doesn't own what the agent makes; ReachOps.made now gives the maker alone). Taken from
-- this Tenant's own audit log: the role entries of each `repository-made` act for an account that
-- isn't the act's maker (`by`). A role kept for its own reasons stays (lead): any later role entry
-- for the same account and repository, a direct grant or a withdrawal, is someone's own act, and
-- a role through membership, an organization's admins or a team is in other tables and untouched.
-- The made_repos rows the same acts gave go too, each recorded as a `grant` entry, so the log says
-- how many. One act of its own, with nobody as `by`, says why; the epoch moves, so what a repository
-- held of these roles lapses within its hold.
CREATE TABLE maker_only_gone (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, repo_id)
) WITHOUT ROWID;

INSERT OR IGNORE INTO maker_only_gone (account_id, repo_id)
SELECT json_extract(l.entry, '$.who.id'), json_extract(l.entry, '$.on.id')
FROM audit_log l
WHERE l.origin IS NULL
  AND json_extract(l.entry, '$.what') = 'role'
  AND json_extract(l.entry, '$.who.kind') = 'account'
  AND json_extract(l.entry, '$.on.kind') = 'repository'
  AND json_extract(l.entry, '$.from.why') = 'repository-made'
  AND json_extract(l.entry, '$.who.id') IS NOT json_extract(l.entry, '$.by.id');

INSERT INTO audit_act (id, head, homes)
SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))), 'at', unixepoch('subsec') * 1000,
  'by', NULL, 'admin', json('false'), 'through', NULL,
  'from', json_object('act', NULL, 'why', 'chain-roles-removed')), '[]'
WHERE EXISTS (SELECT 1 FROM maker_only_gone);

DELETE FROM access
WHERE EXISTS (
  SELECT 1 FROM maker_only_gone g
  WHERE g.account_id = access.account_id AND g.repo_id = access.repo_id
    AND NOT EXISTS (
      SELECT 1 FROM audit_log l
      WHERE json_extract(l.entry, '$.what') = 'role'
        AND json_extract(l.entry, '$.who.kind') = 'account'
        AND json_extract(l.entry, '$.who.id') = g.account_id
        AND json_extract(l.entry, '$.on.kind') = 'repository'
        AND json_extract(l.entry, '$.on.id') = g.repo_id
        AND json_extract(l.entry, '$.from.why') IS NOT 'repository-made'));

INSERT INTO audit_entry (what, who_kind, who_id, on_kind, on_id, before, after)
SELECT 'grant', 'account', m.agent_id, 'repository', m.repo_id, json_object('made', json('true')), NULL
FROM agent_made_repos m JOIN maker_only_gone g ON g.account_id = m.agent_id AND g.repo_id = m.repo_id;

DELETE FROM agent_made_repos
WHERE EXISTS (
  SELECT 1 FROM maker_only_gone g
  WHERE g.account_id = agent_made_repos.agent_id AND g.repo_id = agent_made_repos.repo_id);

-- Each agent whose made rows went: its limits again as auth gave them, with what it still made
-- added while its grant says it makes repositories (MadeRepos.withMade).
UPDATE agent_grants
SET limits = json_set(given, '$.repos', (
  SELECT json_group_array(id) FROM (
    SELECT j.value AS id FROM json_each(agent_grants.given, '$.repos') j
    UNION
    SELECT m.repo_id AS id FROM agent_made_repos m
    WHERE m.agent_id = agent_grants.account_id
      AND json_extract(agent_grants.given, '$.makesRepos') = 1
    ORDER BY id)))
WHERE given IS NOT NULL
  AND json_type(given, '$.repos') = 'array'
  AND account_id IN (SELECT account_id FROM maker_only_gone);

UPDATE tenant SET epoch = epoch + 1 WHERE EXISTS (SELECT 1 FROM maker_only_gone);

DELETE FROM audit_act;
DROP TABLE maker_only_gone;
