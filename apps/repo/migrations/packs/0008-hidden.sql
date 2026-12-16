-- What a clone carries (program design/clone-carries.md, step 2). A deleted or force-pushed branch's
-- commits stay for the restore window, kept by their kept tips, and so do the commits only drafts,
-- open decisions and the merge queue reach. No clone or fetch may be given them, and reads by id,
-- pushes' checks of what they build on aside, still find them.
--
-- `hidden`: a pack of what only those roots reach, which a rewrite split off. Clones, fetches and
-- pushes never see it; repacks never merge it; the engine builds from it when a want needs it.
ALTER TABLE packs ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;

-- Of a pack's live bytes, those only such roots reach (the scan's `hidden`).
ALTER TABLE pack_live ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;

-- Whether a job's root is one a clone may reach (a ref's, a pull request's head here): the roots
-- object lists those first, and says how many.
ALTER TABLE pack_job_roots ADD COLUMN visible INTEGER NOT NULL DEFAULT 0;
