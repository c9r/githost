-- Asleep until then, on a limit of its owner's Claude (a usage limit's reset): not woken before it,
-- and woken by githost then. Null otherwise.
ALTER TABLE Session ADD COLUMN waitsUntil INTEGER;
