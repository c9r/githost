-- A cover in two parts (program design/cover-base.md; packs/cover-ops.ts): a full clone streams a
-- base, a rest, then the packs listed since.
--   kind 'base': what one ref (the default branch as it was built) reached, its pack index stored
--     beside it. Served while that ref (`ref`) hasn't moved away from `tip`: other refs' moving
--     leaves it standing, since that ref still reaches all it holds.
--   kind 'rest': what the advertised refs reach beyond its base's tip, less what the base holds
--     (`base_id`), served beside that base only, under the rules a whole cover had (0010). One with
--     no base is a whole cover, as every cover before this was.
-- At most one of each kind is being built, and one of each is ready: a rest is built in seconds
-- while a base is rebuilt beside the one serving.
ALTER TABLE pack_covers ADD COLUMN kind TEXT NOT NULL DEFAULT 'rest' CHECK (kind IN ('base', 'rest'));
ALTER TABLE pack_covers ADD COLUMN ref TEXT;
ALTER TABLE pack_covers ADD COLUMN tip TEXT;
ALTER TABLE pack_covers ADD COLUMN base_id INTEGER;
DROP INDEX pack_covers_building;
DROP INDEX pack_covers_ready;
CREATE UNIQUE INDEX pack_covers_building ON pack_covers (kind)
WHERE
  state IN ('running', 'reported');
CREATE UNIQUE INDEX pack_covers_ready ON pack_covers (kind)
WHERE
  state = 'ready';
