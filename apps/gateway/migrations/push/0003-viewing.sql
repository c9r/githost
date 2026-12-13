-- Inbox aspect "push" v3 (src/push/presence.ts): subjects this principal is looking at now. A
-- page showing a subject writes its thread keys (`acme/atlas|Issue|12`, lowercased, one row per
-- subject type) with a deadline a few minutes on; a push for that subject meanwhile isn't sent.
-- The Inbox thread still updates. Rows past their deadline are deleted on the next write.
CREATE TABLE viewing (
  key TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);
-- Page URLs name a repository as typed, so presence matches threads without regard to case.
CREATE INDEX threads_key_lower ON threads(lower(key));
