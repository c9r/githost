-- The claude aspect v2: what was given, an Anthropic API key or a Claude subscription's token (from
-- `claude setup-token`), which only a site administrator may give. The box is sealed, so auth can't
-- tell one from the other later; the page says which it is.
ALTER TABLE ClaudeKey ADD COLUMN kind TEXT NOT NULL DEFAULT 'key' CHECK (kind IN ('key', 'token'));
