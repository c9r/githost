-- The ci aspect, version 16: the dependency cache (actions/cache; ci-caches-ops.ts, the gateway's
-- ci/cache.ts). An entry is one archive at `ci/r<repo id>/caches/<id>` in the packs bucket, written
-- by an R2 multipart upload its runner drives a part at a time through RepoService. Its row says
-- its scope (the ref it was written from), key, version and size, its upload while it's
-- `uploading`, the Tenant reservation its bytes settle, and when it was last used, which eviction
-- goes by. Entries are immutable: a key that exists in a scope with that version isn't written again.
CREATE TABLE ci_caches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL,
  run_id INTEGER,
  job_id INTEGER,
  upload_id TEXT,
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  accessed_at INTEGER NOT NULL
);

CREATE INDEX ci_caches_lookup ON ci_caches (scope, version, key, status);
CREATE INDEX ci_caches_lru ON ci_caches (status, accessed_at);

-- The repository's cache cap (GitHub's usage policy): absent, MAX_CACHE_BYTES.
CREATE TABLE ci_cache_policy (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  max_bytes INTEGER NOT NULL
);
