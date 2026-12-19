-- A file uploaded from a repository's page before its commit (githost/githost#286): a receive whose pack
-- holds that one blob (commits/blob-pack.ts). `staged_by` is the account that staged it, the only one
-- whose commit may name it; `blob` is the blob's id, set once its pack is stored. Its commit takes the
-- receive and records the pack; its expiry collects the pack and releases its bytes, as a push's does.
ALTER TABLE receives ADD COLUMN staged_by INTEGER;
ALTER TABLE receives ADD COLUMN blob TEXT;
