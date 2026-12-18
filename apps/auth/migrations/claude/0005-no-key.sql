-- What an account's agents run on in githost's containers is its Codespaces secret ANTHROPIC_API_KEY or
-- CLAUDE_CODE_OAUTH_TOKEN now, kept in its keys object (repo's codespaces-claude aspect), set with GitHub's API or in
-- Settings. This table held one such key for each account, sealed to the engine under CLAUDE_KEYS, which goes with it:
-- nothing moves it, so an account sets its secret before this runs.
DROP TABLE IF EXISTS ClaudeKey;
