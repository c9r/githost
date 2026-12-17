-- An agent's session in its container's browser (docs/api/runners.md): the one-time sign-in codes its
-- session's token asks for (kind 'b', `ghb_`, 60 s, used once), and the browser sessions they open
-- (kind 'w', `ghw_`, the page cookie, at most 12 hours). Each stands for its session and verifies
-- only while that session runs (src/credential/browser-ops.ts). The secret is never stored: hash is
-- its SHA-256, hex. A code's next is the page its sign-in goes on to; a browser session's is null.
-- Expired rows go a few at a time, as new ones are made.
CREATE TABLE BrowserCode (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  next TEXT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, hash)
) STRICT, WITHOUT ROWID;
CREATE INDEX BrowserCodeExpires ON BrowserCode (accountId, expiresAt);
CREATE TABLE BrowserSession (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  next TEXT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, hash)
) STRICT, WITHOUT ROWID;
CREATE INDEX BrowserSessionExpires ON BrowserSession (accountId, expiresAt);
