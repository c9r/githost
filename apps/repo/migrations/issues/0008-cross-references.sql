-- A target's cross-references by source (issues-xref.ts): hasCrossReference seeks here instead of
-- reading every event of a busy issue. Its expressions match the query's exactly.
CREATE INDEX issue_events_xref ON issue_events (
  number,
  json_extract(data, '$.sourceRepoId'),
  json_extract(data, '$.sourceNumber')
) WHERE event = 'cross-referenced';
