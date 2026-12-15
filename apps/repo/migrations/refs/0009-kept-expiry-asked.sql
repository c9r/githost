-- The refs aspect, version 9: an administrator's expiry (POST /refs/kept/expire). Kept tips kept at
-- or before `asked` expire on the next pass, not only those past the restore window; null once the
-- pass that took them finishes, or when none was asked.
ALTER TABLE kept_expiry ADD COLUMN asked INTEGER;
