-- The issues a pull request named, found by the source: when it merges or closes, what each issue it
-- named says of it changes (project-items-sql.ts issuesNamedBy repeats these expressions exactly).
-- issue_events_xref finds a target's sources; this finds a source's targets.
CREATE INDEX issue_events_xref_source ON issue_events (
  json_extract(data, '$.sourceRepoId'),
  json_extract(data, '$.sourceNumber')
) WHERE event = 'cross-referenced';
