-- A base's rest floor (packs/cover-ops.ts REBASE_SHARE): the bytes of the first rest that went ready
-- beside it. A rest asks for a new base only once it has grown past REBASE_SHARE of the base since that
-- floor, and the default branch has moved past the base's tip. What a rest holds beyond what the
-- default branch reaches (other heads' history) is in the floor already, so it never asks for a base
-- that would hold the same as this one (githost/program's loop, 2026-12-16).
ALTER TABLE pack_covers ADD COLUMN rest_floor INTEGER;
