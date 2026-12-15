-- R2 multipart uploads this repository owns (src/repo/uploads.ts): recorded when one starts,
-- forgotten when it completes or is aborted, aborted by the alarm once past `until`.
CREATE TABLE IF NOT EXISTS r2_uploads (
  upload_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS r2_uploads_until ON r2_uploads(until);
