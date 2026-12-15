-- The feed's window (event-path.md, piece C): the oldest seq retention has kept. A cursor older
-- than it is answered 410 `cursor-gone`, never with a page that silently skips what was pruned.
CREATE TABLE feed_window (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  low_seq INTEGER NOT NULL,
  low_at INTEGER NOT NULL
);
