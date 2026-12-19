-- The queue rebuilt on MECHANISMS.md §0: one row per (type, payload) waiting, not one per trigger;
-- no AUTOINCREMENT (it writes sqlite_sequence too); a claim is in memory, so no claim column;
-- attempts written only on failure. The table is its key, so a message is two rows written in and two
-- out: the table's and actor_queue_due's. actor_queue_held has entries only for a message that failed.
--
-- What waits is carried over, joined as the queue joins triggers: each (type, payload) runs by the
-- earliest time any of its rows asked, and again by the latest (`latest`), in the place of its first,
-- at the most urgent of their priorities (0 to 2, the queue's set), with the most attempts and the
-- longest hold any of them had. Where one had failed, `latest` is set even at the same time, as it is
-- when a trigger joins a failed message: dropped at its last attempt, it runs once more for the
-- others. A row that was claimed when this ran had no drain left running it,
-- so it waits like any other. Destructive (the old table goes): code from before it can't read the
-- queue, so a deploy that applies it is the rollback floor once it holds (config/rollback-floor.ts).
CREATE TABLE actor_queue_coalesced (
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  -- Enqueue order, for messages due at the same time; kept when a trigger joins a waiting message.
  messageId INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  scheduled INTEGER NOT NULL,
  -- A later time also asked for (enqueue): the message runs again then if it ran before it.
  latest INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  heldUntil INTEGER,
  lane TEXT GENERATED ALWAYS AS (substr(type, 1, instr(type, '/') - 1)) VIRTUAL,
  PRIMARY KEY (type, payload)
) STRICT, WITHOUT ROWID;
INSERT INTO actor_queue_coalesced (type, payload, messageId, priority, scheduled, latest, attempts, heldUntil)
SELECT
  type,
  payload,
  MIN(messageId),
  MIN(MAX(MIN(priority), 0), 2),
  MIN(scheduled),
  CASE
    WHEN MAX(scheduled) > MIN(scheduled) OR (COUNT(*) > 1 AND MAX(attempts) > 0) THEN MAX(scheduled)
  END,
  MAX(attempts),
  MAX(heldUntil)
FROM actor_queue
GROUP BY type, payload;
DROP TABLE actor_queue;
ALTER TABLE actor_queue_coalesced RENAME TO actor_queue;
CREATE INDEX actor_queue_due ON actor_queue (priority, scheduled, messageId);
CREATE INDEX actor_queue_held ON actor_queue (lane, heldUntil) WHERE heldUntil IS NOT NULL;
