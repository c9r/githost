-- Inbox aspect "inbox" v4: an involvement row's author kind, id and a Bot author's owner (from
-- the snapshot, search/involve.ts), so search items show type Bot and `agent_owner` like issues.
-- NULL on rows kept before: shown as before, until the item's next snapshot.
ALTER TABLE involved ADD COLUMN author_kind TEXT;
ALTER TABLE involved ADD COLUMN author_id INTEGER;
ALTER TABLE involved ADD COLUMN author_owner TEXT;
