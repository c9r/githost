-- The Inbox's decisions aspect, version 3, its last: decisions are gone, and so is the list of those
-- asked of the principal. The aspect keeps this list (src/retired-migrations.ts) only so an object
-- that applied 0001 and 0002 drops what they made.
-- carried: nothing, on purpose. Each row was a copy of a repository's decision, written from its feed.
DROP TABLE IF EXISTS decisions;
