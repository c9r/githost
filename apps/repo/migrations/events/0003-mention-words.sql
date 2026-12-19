-- A cross-reference's event names the text that made it and keeps no sentence of it (events/words.ts):
-- what someone edits out of an issue would stay readable here.
UPDATE repo_events SET payload = json_remove(payload, '$.sentence')
  WHERE type = 'issues.cross_referenced';
