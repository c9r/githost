-- Where each ref's history was last taken back (a deletion, or a forced update): the feed's newest
-- seq then. A push event at or before it names commits its repository may have removed, so a reader
-- who can't write there gets the event without their ids. `refs/tags/` is every tag at once: a push
-- of many tags has no event for each.
CREATE TABLE feed_replaced (
  repo_id INTEGER NOT NULL,
  ref TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repo_id, ref)
) WITHOUT ROWID;
CREATE INDEX feed_replaced_seq ON feed_replaced (seq);
INSERT INTO feed_replaced (repo_id, ref, seq)
SELECT repo_id, json_extract(payload, '$.ref'), MAX(seq) FROM feed_events
WHERE kind = 'refs.pushed' AND json_extract(payload, '$.ref') IS NOT NULL
  AND json_extract(payload, '$.old') <> '0000000000000000000000000000000000000000'
  AND (json_extract(payload, '$.forced') IS NOT 0
    OR json_extract(payload, '$.new') = '0000000000000000000000000000000000000000')
GROUP BY 1, 2;
