-- A decision's timeline items name it and keep no note (events/words.ts): the decision is read for it.
UPDATE issue_events SET data = json_remove(data, '$.note') WHERE event = 'decision';
