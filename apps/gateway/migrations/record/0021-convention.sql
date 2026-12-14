-- Every repository's files are read by convention now (crates/engine/src/record.rs CONVENTION),
-- .githost/config only overriding: a summary stored as "no .githost/" (githost 0) was never
-- looked at that way, so it's marked stale and the next read arms the pass that reads it.
UPDATE record_summary SET gen = -1 WHERE githost = 0;
