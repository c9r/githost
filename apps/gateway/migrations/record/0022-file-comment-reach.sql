-- Repo aspect "record" v22: an issue file's comment's reach (issues/reach.ts), as comments.reach
-- holds a database comment's: JSON {login: "now"|"send"}, null when it chose nothing. Kept with the
-- comment's id, which the index never rebuilds; the commit carries `Reach-Now:` trailers too.
ALTER TABLE file_comment_ids ADD COLUMN reach TEXT;
