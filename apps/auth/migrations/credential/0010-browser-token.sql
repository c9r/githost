-- An agent's browser signed in with the agent's own token, not a session's (docs/api/runners.md, "An
-- agent's own browser"). `token` names that token, and `grantVersion` the agent's grant version when its
-- code was made, which the browser session it opens keeps: a page verifies only while that token is
-- live and that version stands, so revoking or rotating the token, a narrower grant or a stop ends the
-- browser at its next page. Both null for a code or browser session a session made, and for a person's.
ALTER TABLE BrowserCode ADD COLUMN token TEXT;
ALTER TABLE BrowserCode ADD COLUMN grantVersion INTEGER;
ALTER TABLE BrowserSession ADD COLUMN token TEXT;
ALTER TABLE BrowserSession ADD COLUMN grantVersion INTEGER;
