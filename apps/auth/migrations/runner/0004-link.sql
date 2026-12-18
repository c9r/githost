-- The runner aspect v4: whether a computer's socket to githost is open, as its RunnerQueue last told it
-- (runner/link), and when it opened or closed (ms). Null: it has never had one (a githostd that polls, or
-- a container), and its last call says whether it's online. Written once each time it opens or closes.
ALTER TABLE Runner ADD COLUMN linked INTEGER CHECK (linked IN (0, 1));
ALTER TABLE Runner ADD COLUMN linkedAt INTEGER;
