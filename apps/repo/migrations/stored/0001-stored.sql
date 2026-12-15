-- The stored aspect's table (src/stored): the repository's stored bytes, one row, and what of them the
-- payer's Tenant hasn't been told. Only stored-sql.ts writes it.
--   bytes: everything this repository keeps that counts toward its payer's storage.
--   unsettled: the part of `bytes`' changes not yet sent, coalesced across writes.
--   pending_*: the settle in flight (its id and amount), resent unchanged until the Tenant answers,
--     so a retry after an answer that was lost is the same idempotent call.
--   queued: 1 while a stored/settle message is in the queue (one at a time).
CREATE TABLE stored (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL DEFAULT 0,
  unsettled INTEGER NOT NULL DEFAULT 0,
  pending_seq INTEGER,
  pending_bytes INTEGER,
  seq INTEGER NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0, 1))
);
INSERT INTO stored (id) VALUES (1);
