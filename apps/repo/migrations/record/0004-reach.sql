-- A comment file githost wrote: how each agent it mentions hears it, as judged at submit
-- (issues-reach.ts), JSON {"<account id>": "now" | "send"}; null for none, or one pushed with git.
ALTER TABLE record_comment_ids ADD COLUMN reach TEXT;
