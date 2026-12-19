-- A cross-reference keeps no sentence of the text that made it (migrations/events/0003).
UPDATE feed_events SET payload = json_remove(payload, '$.sentence')
  WHERE kind = 'issues.cross_referenced';
