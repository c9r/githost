-- Decision files are gone (asking and answering happen on issues and in comments): the record no
-- longer indexes a decisions folder, feeds open decisions to Inboxes, or keeps what followed an
-- answer. Their rows and tables go; the next pass rebuilds the index without them.
DELETE FROM record_files WHERE kind IN ('decision', 'decision_readme');
DELETE FROM record_files_next WHERE kind IN ('decision', 'decision_readme');
ALTER TABLE record_files DROP COLUMN decided_sha;
ALTER TABLE record_files DROP COLUMN decided_at;
ALTER TABLE record_files DROP COLUMN decided_by;
ALTER TABLE record_files DROP COLUMN known;
ALTER TABLE record_files DROP COLUMN feedback_sha;
ALTER TABLE record_files DROP COLUMN feedback_at;
ALTER TABLE record_files DROP COLUMN feedback_by;
ALTER TABLE record_files_next DROP COLUMN decided_sha;
ALTER TABLE record_files_next DROP COLUMN decided_at;
ALTER TABLE record_files_next DROP COLUMN decided_by;
ALTER TABLE record_files_next DROP COLUMN known;
ALTER TABLE record_files_next DROP COLUMN feedback_sha;
ALTER TABLE record_files_next DROP COLUMN feedback_at;
ALTER TABLE record_files_next DROP COLUMN feedback_by;
DROP TABLE IF EXISTS record_feed_told;
DROP TABLE IF EXISTS record_feed_pending;
DELETE FROM record_meta WHERE k IN ('feed_v', 'feed_armed');
-- The answers aspect's tables (who was told of an answer, and what they said back).
DROP TABLE IF EXISTS answers;
DROP TABLE IF EXISTS answer_told;
DROP TABLE IF EXISTS answer_replies;
