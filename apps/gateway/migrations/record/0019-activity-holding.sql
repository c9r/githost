-- An activity row's `project` is now the deepest project holding all the commit's work, not the
-- deepest it touches (crates/engine/src/record.rs Places::holding): summaries computed since
-- migration 18 are marked stale, so the next read arms the compute that relabels them.
UPDATE record_summary SET gen = -1 WHERE githost = 1;
