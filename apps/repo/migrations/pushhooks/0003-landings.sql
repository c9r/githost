-- Workflows (docs/using/hooks.md, "React to an issue"): hooks that act later, as whoever landed
-- register.ts. Kept with the registration, and kept across a config-only change, which leaves
-- register.ts as it was.
-- `landing`: what landed it, the ref's move and the pull request if one did (JSON, pushhooks.ts Landing).
ALTER TABLE push_hook_registration ADD COLUMN landing TEXT;

-- What set a run off when that's no ref update (JSON, @githost/hooks/types RunCause): its ref, old
-- and new are then ''.
ALTER TABLE push_hook_runs ADD COLUMN cause TEXT;
