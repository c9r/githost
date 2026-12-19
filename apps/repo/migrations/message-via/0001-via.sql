-- The program a person's message was sent through: their token's name as it was then, shown as
-- "mona via agent-programs" (githost#112). Null for one they sent themselves, and for an agent's.
ALTER TABLE timeline_message ADD COLUMN via TEXT;
