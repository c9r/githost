-- The program a person wrote or acted through: their personal token's name as it was then, shown as
-- "c9r via agent-programs" (githost#112). Null for what they did themselves, and for an agent's.
ALTER TABLE issues ADD COLUMN author_via TEXT;
ALTER TABLE issue_comments ADD COLUMN author_via TEXT;
ALTER TABLE issue_events ADD COLUMN actor_via TEXT;
-- The app id performed_via_github_app gives that program, minted from the token's record id (lib's
-- viaAppOf); null where author_via / actor_via is.
ALTER TABLE issues ADD COLUMN author_via_app INTEGER;
ALTER TABLE issue_comments ADD COLUMN author_via_app INTEGER;
ALTER TABLE issue_events ADD COLUMN actor_via_app INTEGER;
