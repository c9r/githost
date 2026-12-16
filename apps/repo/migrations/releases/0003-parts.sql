-- The releases aspect, version 3: an asset uploaded in parts. Its R2 multipart upload's id, set when
-- the upload begins (POST /releases/:id/assets/uploads) and kept here, never given to the caller;
-- NULL for an asset uploaded in one request. An upload left incomplete is removed by
-- releases/expire-upload (its row) and by the bucket's lifecycle rule (its parts, 7 days by default).
ALTER TABLE release_assets ADD COLUMN upload_id TEXT;
