-- A personal token's app id, as GitHub's performed_via_github_app names the program a person acts
-- through (githost#112): random (lib's newTokenAppId), so it derives from nothing anyone else is
-- shown, and kept by a rotation. The record keeps it beside each act; GET /apps/{slug} finds the
-- token by it. Null for sessions.
ALTER TABLE Token ADD COLUMN appId INTEGER;
CREATE INDEX TokenApp ON Token (appId) WHERE appId IS NOT NULL;
