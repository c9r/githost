-- The owner's claude.ai sign-in is now set by a person in githost (PUT /claude-login/seed), never from the engine's
-- CLAUDE_LOGIN secret, which is gone (program projects/keys/notebooks/claude-login.md, "Set in githost"). githost has no
-- users to carry over, so the table is made again: a login kept from the secret is dropped, and its person sets it.
--
-- `box` is `claudeAiOauth` sealed to the engine Worker (lib's sealed-box.ts, context `claude-login a<accountId>`):
-- nothing in auth opens it, so neither this table nor anything read from it holds the sign-in. Never exported.
DROP TABLE ClaudeLogin;
CREATE TABLE ClaudeLogin (
  accountId INTEGER NOT NULL PRIMARY KEY,
  box TEXT NOT NULL,
  -- When the sealed pair's access token expires (ms): a PUT is kept only if later.
  expiresAt INTEGER NOT NULL,
  -- Up with each login a person sets: a PUT or renewal carrying an older one never keeps a pair.
  generation INTEGER NOT NULL,
  -- The person who set it (an account id), and when: the one person whose Remote Control may run on it.
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL,
  -- The lease: the container start (the engine's boot id) holding the pair, its agent, and until when. Null: nobody.
  holder TEXT,
  holderAgent INTEGER,
  leaseUntil INTEGER,
  updatedAt INTEGER NOT NULL
) STRICT;

-- Every (container start, generation) given the pair (claude-login-ops.ts). A start is given a login once by POST
-- /claude-login, never again, so nothing left in a container can take it after githostd did; the start holding the
-- lease is given each newer generation once more, as `reseeded`. `at` is the start's last call: every call bearing it
-- touches it, and a start is forgotten only after 30 days without one (BOOTS_KEPT_MS).
DROP TABLE ClaudeLoginBoot;
CREATE TABLE ClaudeLoginBoot (
  boot TEXT NOT NULL,
  generation INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (boot, generation)
) STRICT;
