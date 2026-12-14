-- Watches aspect v3 (src/watches/store.ts): a change undone is no change. A pending push keeps
-- each changed path's blob before and after (the engine's overlap walk, `oids`), as a JSON
-- object path → [before, after]; NULL where the push's source doesn't say (a server-side
-- commit, a merged pull request). The watch step turns them into the watcher's facets, so the
-- Inbox's settle compare (events/slots.ts) sees a file set back as it was.
ALTER TABLE watch_pending ADD COLUMN oids TEXT;
