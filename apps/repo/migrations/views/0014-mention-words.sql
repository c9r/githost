-- A cross-reference keeps no sentence of the text that made it (migrations/events/0003).
UPDATE actor_feed SET payload = json_remove(payload, '$.sentence')
  WHERE kind = 'issues.cross_referenced';
