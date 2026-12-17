-- The newest seq of each state event a stream applied here (a name, a visibility, a chain, a cap), so
-- a refused one replayed late can't set what a newer one already replaced (ingest-ops.ts replay).
CREATE TABLE latest (
  stream_kind TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (stream_kind, stream_id, type)
) WITHOUT ROWID;
