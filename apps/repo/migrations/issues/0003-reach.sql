-- A comment's reach: how each agent it mentions hears it, as judged at submit (issues-reach.ts):
-- JSON {"<account id>": "now" | "send"}, or null when none was chosen.
ALTER TABLE issue_comments ADD COLUMN reach TEXT;
