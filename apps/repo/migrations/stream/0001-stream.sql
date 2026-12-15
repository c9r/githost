-- The stream aspect (program notebooks/notify-at-ingest.md): how far this Inbox has applied each
-- sender's ordered stream of deliveries. A repository's stream is per epoch (its transfer
-- generation): a newer epoch restarts it at seq 1, and an older one is superseded.
CREATE TABLE inbox_streams (
  kind TEXT NOT NULL CHECK (kind IN ('repo')),
  id INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  acked INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
