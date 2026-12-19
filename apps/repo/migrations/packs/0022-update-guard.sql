-- What clean-up may delete after the roots log's update, held to what the code before it judged
-- (guard-sql.ts; program projects/platform/notebooks/pack-upkeep.md, "What the roots log needs
-- before it lands"). The roots log changes how a job is given its roots, and a fault there would
-- show as a rewrite dropping what an older one kept. So every pack listed at the update keeps the
-- last scan's numbers from before it, a replacement that drops clearly more is held for a person,
-- the first replacement in the repository waits a day, and a replaced pack is kept a week.
--
-- pack_guard: each pack listed at the update (a repack of guarded packs passes it on to its
-- output). `unreachable`, `duplicates`, `scanned_at`: the last scan's (pack_live) before the
-- update, null where none had looked. `only_hidden`: for a pack listed hidden, which holds only
-- what hidden roots reach (kept tips, drafts, open decisions, the merge queue), all its bytes: they
-- may go when those roots do, in the ordinary way. Null for any other pack, which keeps the
-- comparison with what the scan judged unneeded (architect: a log that left out a whole kind of
-- hidden root would otherwise pass). `hidden`: listed hidden (what only kept roots reach), as a
-- pack put back is listed again. `replaced_at`: when it was first replaced (kept a week from
-- then). `held`: why a rewrite of it was held, until a person lets it go; `released_at`: when they
-- did, after which its rewrite isn't compared again.
CREATE TABLE pack_guard (
  key TEXT PRIMARY KEY,
  objects INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  hidden INTEGER NOT NULL,
  unreachable INTEGER,
  duplicates INTEGER,
  only_hidden INTEGER,
  scanned_at INTEGER,
  replaced_at INTEGER,
  held TEXT,
  held_at INTEGER,
  released_at INTEGER
) WITHOUT ROWID;
INSERT INTO pack_guard (key, objects, bytes, hidden, unreachable, duplicates, only_hidden, scanned_at)
SELECT p.key, p.objects, p.bytes, p.hidden, l.unreachable, l.duplicates,
  CASE WHEN p.hidden != 0 THEN p.bytes END, l.at
FROM packs p LEFT JOIN pack_live l ON l.key = p.key;

-- The repository's guard, only where it had packs at the update. `since`: the update. `first`: the
-- first replacement's record (JSON: the pack, what it would drop, what the last scan judged, the
-- branches deleted or force-pushed since) and `first_at`, when it was recorded: nothing is replaced
-- until a day after. `removal_at`: the last removal someone asked for. `stopped_at`, `stopped`: clean-
-- up stopped (an old pack put back), until a person restarts it.
CREATE TABLE pack_guard_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  since INTEGER NOT NULL,
  first TEXT,
  first_at INTEGER,
  removal_at INTEGER,
  stopped_at INTEGER,
  stopped TEXT
);
INSERT INTO pack_guard_state (id, since)
SELECT 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
WHERE EXISTS (SELECT 1 FROM packs);
