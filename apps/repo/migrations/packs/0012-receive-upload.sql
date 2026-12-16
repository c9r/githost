-- A push whose pack goes to R2 before the engine sees it (push-via-r2.md): the multipart upload its
-- start made, which the receive owns until it ends. The receive's expiry aborts it, so no upload is
-- left that nothing will end. Null: none (the engine stores the pack, or one put does).
ALTER TABLE receives ADD COLUMN upload_id TEXT;
