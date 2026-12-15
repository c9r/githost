-- The imports aspect, version 1: each import's R2 multipart upload, owned here from its start until
-- it completes or expires (imports/expire aborts it). The bytes go straight to R2, by presigned URL
-- or through RepoService, never through this object.
CREATE TABLE imports (
  import_id TEXT PRIMARY KEY,
  upload_id TEXT NOT NULL,
  -- tmp/imports/<repo>/<import_id>
  object_key TEXT NOT NULL,
  until INTEGER NOT NULL
);
