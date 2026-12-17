-- The event that told each mentioned agent (program#379): a numbered issue's comment_created, or an
-- issue file's record.file_changed, which tells for the comments its push added. Its Inbox's ack of
-- that event is what marks the mention heard.
ALTER TABLE mention_heard ADD COLUMN told_seq INTEGER;
CREATE INDEX mention_heard_told ON mention_heard (account_id, told_seq);
