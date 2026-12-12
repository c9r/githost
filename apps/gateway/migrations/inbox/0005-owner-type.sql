-- Inbox aspect "inbox" v5: an involvement row's Bot author's owner type, from the snapshot
-- (search/involve.ts), as collab v3 keeps it on issues. NULL on rows kept before: {login, type:
-- null} until the item's next snapshot.
ALTER TABLE involved ADD COLUMN author_owner_type TEXT;
