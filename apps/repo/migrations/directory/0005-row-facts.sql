-- The directory's repository facts, version 5: what a repository's row shows beyond its own facts,
-- from Repo's repo/facts. The latest push to a ref that isn't a review ref (its ref and who made it,
-- null before the first), how many refs it has but review refs, and how many pulls are open.
ALTER TABLE repos ADD COLUMN last_push_ref TEXT;
ALTER TABLE repos ADD COLUMN last_push_id INTEGER;
ALTER TABLE repos ADD COLUMN refs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN open_pulls INTEGER NOT NULL DEFAULT 0;
