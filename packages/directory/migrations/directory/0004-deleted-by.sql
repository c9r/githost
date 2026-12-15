-- Who deleted a repository in its restore window (markDeleted): the restore page names them.
-- Null for one deleted before this column, or by no one (an account's retirement), and cleared
-- by a restore.
ALTER TABLE repos ADD COLUMN deleted_by INTEGER;
