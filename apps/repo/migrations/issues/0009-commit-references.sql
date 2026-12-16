-- A commit's mention of an issue, found by its issue and commit (referencedByCommit) without
-- reading every event: a page of commits can be read again. Its expression matches the query's.
CREATE INDEX issue_events_referenced ON issue_events (number, json_extract(data, '$.commitOid'))
  WHERE event = 'referenced';
