-- A repository's stream restarts at seq 1 when a transfer brings it here (or back here): the
-- sender's epoch is the repository's transfer generation, and a newer one resets this row. An older
-- epoch is a stream that has moved on, answered 410 so its sender drops it.
ALTER TABLE streams ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
