-- The ingest aspect: how far each stream delivering here has been applied. A batch is applied in
-- order and once: events at or before acked_seq are acked again, and a gap is answered resendFrom.
CREATE TABLE streams (
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'account')),
  id INTEGER NOT NULL,
  acked_seq INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
