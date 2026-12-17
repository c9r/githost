-- What 0019 missed: a role an agent above a repository's maker holds there because the making gave
-- it, where no `repository-made` audit entry says so (rev-auth: a role written before that audit
-- existed). Found from what's here now instead of the log: a repository in agent_made_repos, an
-- agent in the chain of an agent with a made row there (accounts.chain, the directory's copy of
-- auth's tree, which migrates before reach), and that agent's `access` row or made row there. An
-- agent whose chain hasn't arrived here (chain NULL or unreadable) names nobody above it. As in
-- 0019: a role someone gave since for their own reasons stays (any role entry for the account and
-- repository that isn't the making's or a removal's); a role through membership, an organization's
-- admins or a team is in other tables and untouched; each made row that goes is recorded as a
-- `grant` entry; one act of its own, with nobody as `by`, says why; the epoch moves.
CREATE TABLE chain_roles_gone (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, repo_id)
) WITHOUT ROWID;

INSERT OR IGNORE INTO chain_roles_gone (account_id, repo_id)
SELECT c.value, m.repo_id
FROM agent_made_repos m
JOIN accounts a ON a.account_id = m.agent_id
JOIN json_each(CASE WHEN json_valid(a.chain) AND json_type(a.chain) = 'array' THEN a.chain ELSE '[]' END) c
-- An agent's id (packages/directory AGENT_IDS): the person at the chain's root is the maker's cap,
-- not a holder the making gave a role.
WHERE c.type = 'integer' AND c.value >= 1099511627776 AND c.value <> m.agent_id
  -- Something to take: a role nobody gave since, or a made row. (A chain agent left only a role
  -- given since names nothing, so a second run finds nothing and makes no act.)
  AND ((EXISTS (SELECT 1 FROM access x WHERE x.repo_id = m.repo_id AND x.account_id = c.value)
      AND NOT EXISTS (
        SELECT 1 FROM audit_log l
        WHERE json_extract(l.entry, '$.what') = 'role'
          AND json_extract(l.entry, '$.who.kind') = 'account'
          AND json_extract(l.entry, '$.who.id') = c.value
          AND json_extract(l.entry, '$.on.kind') = 'repository'
          AND json_extract(l.entry, '$.on.id') = m.repo_id
          AND json_extract(l.entry, '$.from.why') IS NOT 'repository-made'
          AND json_extract(l.entry, '$.from.why') IS NOT 'chain-roles-removed'))
    OR EXISTS (SELECT 1 FROM agent_made_repos o WHERE o.repo_id = m.repo_id AND o.agent_id = c.value));

INSERT INTO audit_act (id, head, homes)
SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))), 'at', unixepoch('subsec') * 1000,
  'by', NULL, 'admin', json('false'), 'through', NULL,
  'from', json_object('act', NULL, 'why', 'chain-roles-removed')), '[]'
WHERE EXISTS (SELECT 1 FROM chain_roles_gone);

DELETE FROM access
WHERE EXISTS (
  SELECT 1 FROM chain_roles_gone g
  WHERE g.account_id = access.account_id AND g.repo_id = access.repo_id
    AND NOT EXISTS (
      SELECT 1 FROM audit_log l
      WHERE json_extract(l.entry, '$.what') = 'role'
        AND json_extract(l.entry, '$.who.kind') = 'account'
        AND json_extract(l.entry, '$.who.id') = g.account_id
        AND json_extract(l.entry, '$.on.kind') = 'repository'
        AND json_extract(l.entry, '$.on.id') = g.repo_id
        AND json_extract(l.entry, '$.from.why') IS NOT 'repository-made'
        AND json_extract(l.entry, '$.from.why') IS NOT 'chain-roles-removed'));

INSERT INTO audit_entry (what, who_kind, who_id, on_kind, on_id, before, after)
SELECT 'grant', 'account', m.agent_id, 'repository', m.repo_id, json_object('made', json('true')), NULL
FROM agent_made_repos m JOIN chain_roles_gone g ON g.account_id = m.agent_id AND g.repo_id = m.repo_id;

DELETE FROM agent_made_repos
WHERE EXISTS (
  SELECT 1 FROM chain_roles_gone g
  WHERE g.account_id = agent_made_repos.agent_id AND g.repo_id = agent_made_repos.repo_id);

-- Each agent named: its limits again as auth gave them, with what it still made added while its
-- grant says it makes repositories (MadeRepos.withMade).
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
  AND account_id IN (SELECT account_id FROM chain_roles_gone);

UPDATE tenant SET epoch = epoch + 1 WHERE EXISTS (SELECT 1 FROM chain_roles_gone);

DELETE FROM audit_act;
DROP TABLE chain_roles_gone;
