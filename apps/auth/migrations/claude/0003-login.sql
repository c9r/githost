-- The owner's claude.ai sign-in (src/claude/claude-ops.ts, program projects/keys/notebooks/claude-login.md), kept for the
-- one opted-in agent container that holds it under Remote Control. At most one row, at the account the deployment
-- names (CLAUDE_LOGIN_ACCOUNT), seeded from the engine's CLAUDE_LOGIN.
--
-- `box` is `claudeAiOauth` sealed to the engine Worker (lib's sealed-box.ts, context `claude-login a<accountId>`):
-- nothing in auth opens it, so neither this table nor anything read from it holds the sign-in. Never exported.
CREATE TABLE ClaudeLogin (
  accountId INTEGER NOT NULL PRIMARY KEY,
  box TEXT NOT NULL,
  -- When the sealed pair's access token expires (ms): a PUT is kept only if later.
  expiresAt INTEGER NOT NULL,
  -- SHA-256 (hex) of the CLAUDE_LOGIN this row was last seeded from: another one re-seeds.
  seed TEXT NOT NULL,
  -- Bumped by each seeding: a PUT or a renewal carrying an older one is refused.
  generation INTEGER NOT NULL,
  -- The container start (the engine's boot id) last given the pair: it isn't given to that boot again.
  givenBoot TEXT,
  -- The lease: the agent holding the pair, and until when. Null: nobody.
  holder INTEGER,
  leaseUntil INTEGER,
  updatedAt INTEGER NOT NULL
) STRICT;
