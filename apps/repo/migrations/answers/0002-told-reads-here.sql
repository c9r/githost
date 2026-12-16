-- 0: their work is in another repository and they can't read this one, so nothing here was sent to
-- them (the comment on their work told them). A later answer isn't sent to them either.
ALTER TABLE answer_told ADD COLUMN reads_here INTEGER NOT NULL DEFAULT 1;
