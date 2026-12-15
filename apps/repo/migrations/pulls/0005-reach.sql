-- How the agents a review or a line comment mentions hear it, as judged when it was written
-- (issues-reach.ts): JSON {"<account id>": "now" | "send"}; null when it chose nothing.
ALTER TABLE reviews ADD COLUMN reach TEXT;
ALTER TABLE review_comments ADD COLUMN reach TEXT;
