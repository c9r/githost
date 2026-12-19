-- The pushhooks aspect, version 8: a repository's mods act as its own bot, within what register.ts
-- declares: its `permissions` (JSON; null: it declares none, and the default holds).
ALTER TABLE push_hook_registration ADD COLUMN permissions TEXT;
