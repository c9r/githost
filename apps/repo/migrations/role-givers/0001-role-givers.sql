-- Role givers, version 1 (an aspect of its own, beside reach, whose `access` it adds to): who gave an
-- agent its role on a repository, where an agent did: the first agent of the giver's tree (the one a
-- person made). Null: a person gave it, or nobody is named. An agent given its role from its own tree
-- still counts as its maker in a required review (RoleAnswer.countsAs).
ALTER TABLE access ADD COLUMN giver_root INTEGER;

-- Today's rows, from the audit log: the last role entry of each agent's row, where an agent gave it.
-- The first of that agent's tree is the last agent of its chain, creator first: as the entry kept it,
-- which stands when the giver's account has gone, else as `accounts` has it, else the giver itself.
UPDATE access SET giver_root = (
  SELECT COALESCE(
    (SELECT c.value FROM json_each(
        CASE WHEN json_valid(last.chain) AND json_type(last.chain) = 'array' THEN last.chain ELSE '[]' END) c
      WHERE c.type = 'integer' AND c.value >= 1099511627776
      ORDER BY c.key DESC LIMIT 1),
    (SELECT c.value FROM accounts g, json_each(
        CASE WHEN json_valid(g.chain) AND json_type(g.chain) = 'array' THEN g.chain ELSE '[]' END) c
      WHERE g.account_id = last.giver AND c.type = 'integer' AND c.value >= 1099511627776
      ORDER BY c.key DESC LIMIT 1),
    last.giver)
  FROM (
    SELECT json_extract(l.entry, '$.by.id') AS giver, json_extract(l.entry, '$.by.chain') AS chain
    FROM audit_log l
    WHERE l.origin IS NULL
      AND json_extract(l.entry, '$.who.kind') = 'account'
      AND json_extract(l.entry, '$.who.id') = access.account_id
      AND json_extract(l.entry, '$.what') = 'role'
      AND json_extract(l.entry, '$.on.kind') = 'repository'
      AND json_extract(l.entry, '$.on.id') = access.repo_id
    ORDER BY l.seq DESC LIMIT 1) last
  WHERE last.giver >= 1099511627776)
WHERE account_id >= 1099511627776;

-- What a repository holds of these answers lapses.
UPDATE tenant SET epoch = epoch + 1 WHERE EXISTS (SELECT 1 FROM access WHERE giver_root IS NOT NULL);
