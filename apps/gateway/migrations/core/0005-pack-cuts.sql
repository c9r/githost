-- Repo aspect "core" v5: a fetch whose haves cover a pack's bottom streams the newest packs in the
-- Worker (fetch/plan.ts). Per pack: `bottom`, the commits outside it that hold everything it points
-- to (comma-separated; NULL: not proved, never streamed incrementally), and `heads`, the ref values
-- it holds (comma-separated). And `merged`: the packs a repack's output replaced, so a push checked
-- against them isn't marked as possibly overlapping it (repo.ts insertPack).
ALTER TABLE packs ADD COLUMN bottom TEXT;
ALTER TABLE packs ADD COLUMN heads TEXT;
ALTER TABLE packs ADD COLUMN merged TEXT;
