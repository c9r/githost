-- Each item's history as GitHub's burn-up counts it (Projects.ItemState): a row when it's added (`was`
-- null) and whenever its state changes, with the state it left, so the chart reads only the changes
-- in its range (projects-sql.ts selectStates) and walks back from what each item is now. Written by
-- projects-sql.ts insertItem, convertItem and setFacts; deleteItem drops an item's rows.
CREATE TABLE item_states (
  item_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'completed', 'not_planned', 'closed')),
  was TEXT CHECK (was IN ('open', 'completed', 'not_planned', 'closed')),
  PRIMARY KEY (item_id, at)
) WITHOUT ROWID;
-- The changes since a time, newest first: the burn-up's one read. It holds what the read answers (and
-- the key's item_id), so each change read is one index entry and no lookup.
CREATE INDEX item_states_at ON item_states (at DESC, state, was);

-- When the history began: before it, only when each item was added and when it closed are known.
ALTER TABLE project ADD COLUMN states_from INTEGER;
UPDATE project SET states_from = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE EXISTS (SELECT 1 FROM items);

-- The past, from what each item holds: added in the state it had then (open, unless it had already
-- closed), and closed at its closedAt.
INSERT INTO item_states (item_id, at, state, was)
SELECT item_id, created_at,
  CASE
    WHEN content_type = 'DraftIssue' OR facts ->> '$.state' = 'open'
      OR coalesce(facts ->> '$.closedAt', 0) > created_at THEN 'open'
    WHEN facts ->> '$.isPull' THEN CASE WHEN facts ->> '$.merged' THEN 'completed' ELSE 'closed' END
    WHEN facts ->> '$.stateReason' IN ('not_planned', 'duplicate') THEN 'not_planned'
    ELSE 'completed'
  END,
  NULL
FROM items;

INSERT INTO item_states (item_id, at, state, was)
SELECT item_id, facts ->> '$.closedAt',
  CASE
    WHEN facts ->> '$.isPull' THEN CASE WHEN facts ->> '$.merged' THEN 'completed' ELSE 'closed' END
    WHEN facts ->> '$.stateReason' IN ('not_planned', 'duplicate') THEN 'not_planned'
    ELSE 'completed'
  END,
  'open'
FROM items
WHERE content_type != 'DraftIssue' AND facts ->> '$.state' = 'closed'
  AND facts ->> '$.closedAt' > created_at;
