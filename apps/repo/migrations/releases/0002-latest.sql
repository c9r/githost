-- The releases aspect, version 2: what a release's writer asked of "latest" (GitHub's make_latest).
-- NULL: by when it was published. -1: never the latest. Else when it was made the latest, which
-- outranks every release published before then.
ALTER TABLE releases ADD COLUMN latest_at INTEGER;
DROP INDEX releases_latest;
-- GET /releases/latest (selectLatestRow), whose terms these are.
CREATE INDEX releases_latest
  ON releases (MAX(published_at, COALESCE(latest_at, 0)), release_id)
  WHERE draft = 0 AND prerelease = 0 AND latest_at IS NOT -1;
