-- What a key looks like (lib's known-keys.ts Shape, as JSON), for the stand-in made in its place: noted as
-- it's saved, since nothing here can open it again. '' on a key from before: one githost doesn't know.
ALTER TABLE keys_saved ADD COLUMN shape TEXT NOT NULL DEFAULT '';
