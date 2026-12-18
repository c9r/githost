-- The pushhooks aspect, version 7: a registration is register.ts's hooks alone, with no switches from
-- .githost/config.
ALTER TABLE push_hook_registration DROP COLUMN builtins;
