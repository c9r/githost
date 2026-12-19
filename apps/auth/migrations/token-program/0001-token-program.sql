-- Whether a personal token is its person's own hands: 1 for gh's device flow, approved by the person
-- at their own terminal, whose acts are shown as the person's alone. 0 for any other, whose acts a
-- person makes through it are shown as its name's, "mona via agent-programs" (githost#112).
ALTER TABLE Token ADD COLUMN ownHands INTEGER NOT NULL DEFAULT 0;
-- A personal token's app id, as GitHub's performed_via_github_app names the program a person acts
-- through (githost#112): random (lib's newTokenAppId), so it derives from nothing anyone else is
-- shown, and kept by a rotation. The record keeps it beside each act; GET /apps/{slug} finds the
-- token by it. Null for sessions.
ALTER TABLE Token ADD COLUMN appId INTEGER;
CREATE INDEX TokenApp ON Token (appId) WHERE appId IS NOT NULL;
