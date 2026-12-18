-- A person's claude.ai sign-in is their user Codespaces secret REMOTE_CONTROL_CREDENTIALS_JSON now, kept with its
-- lease in their keys object (repo's codespaces-claude aspect), set with GitHub's API. The old store, and the one-time
-- carry out of it, go.
DROP TABLE IF EXISTS ClaudeLogin;
DROP TABLE IF EXISTS ClaudeLoginBoot;
